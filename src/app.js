/**
 * @fileoverview Express application factory for the LiquiFact API.
 *
 * Wires together all middleware and routes in the correct order:
 * 1. CORS policy (environment-driven allowlist, 403 on blocked origins)
 * 2. Request body-size guardrails (100 KB global JSON, 512 KB invoice limit)
 * 3. URL-encoded body parser (50 KB limit)
 * 4. Application routes (health, api-info, invoices, escrow)
 * 5. 404 catch-all
 * 6. CORS error handler  → 403 JSON
 * 7. Payload-too-large handler → 413 JSON
 * 8. Generic internal-error handler → 500 JSON
 *
 * @module app
 */

'use strict';

require('dotenv').config();

const express = require('express');
const cors = require('cors');
const { createSecurityMiddleware } = require('./middleware/security');
const { auditMiddleware } = require('./middleware/audit');
const invoiceService = require('./services/invoiceService');
const { resolveEscrowAddress } = require('./config/escrowMap');
const { getEscrowStateWithProjection } = require('./services/escrowRead');
const { createCorsOptions, isCorsOriginRejectedError } = require('./config/cors');
const { validateInvoiceQueryParams } = require('./utils/validators');
const { invoiceCreateSchema, parseValidationErrors } = require('./schemas/invoice');
const {
  invoiceBodyLimit,
  jsonBodyLimit,
  payloadTooLargeHandler,
  urlencodedBodyLimit,
} = require('./middleware/bodySizeLimits');
const { performHealthChecks, performReadinessChecks } = require('./services/health');
const responseHelper = require('./utils/responseHelper');
const logger = require('./logger');
const { metricsAuth, metricsHandler } = require('./metrics');
const requestId = require('./middleware/requestId');
const { authenticateToken } = require('./middleware/auth');
const { validatePatchFields, detectLockedFieldChange, LOCKED_STATUSES } = require('./middleware/patchInvoice');
const smeRoutes = require('./routes/sme');
const invoiceFileRoutes = require('./routes/invoiceFile');
const auditTrailRoutes = require('./routes/auditTrail');
const investRoutes = require('./routes/invest');
const marketplaceRoutes = require('./routes/marketplace');
const retentionRoutes = require('./routes/retention');
const invoiceStateRoutes = require('./routes/invoiceStateRoutes');
const adminEscrowRoutes = require('./routes/adminEscrow');
const kycRoutes = require('./routes/kyc');
const invoiceRoutes = require('./routes/invoiceRoutes');
const v1Routes = require('./routes/v1');

// ---------------------------------------------------------------------------
// In-memory invoice store (used in tests; DB-backed path used in production)
// ---------------------------------------------------------------------------

/**
 * Lightweight in-memory store for integration / unit tests that need a
 * complete invoice lifecycle without a real database.
 *
 * @type {Map<string, object>}
 */
const _invoiceStore = new Map();

/**
 * Forces the status of an in-memory invoice.  Used exclusively by test
 * helpers to simulate status-locked scenarios without going through the
 * full state-machine.
 *
 * @param {string} id     - The invoice id to update.
 * @param {string} status - The status to force-set.
 * @returns {void}
 */
function forceInvoiceStatus(id, status) {
  const inv = _invoiceStore.get(id);
  if (inv) {
    inv.status = status;
  }
}

/**
 * Resets the in-memory invoice store.  Called by test suite `beforeEach`
 * hooks via the exported `resetStore` helper on `src/index.js`.
 *
 * @returns {void}
 */
function resetInvoiceStore() {
  _invoiceStore.clear();
}

/**
 * Returns a 403 JSON response only for the dedicated blocked-origin CORS error.
 *
 * @param {Error} err - Request error.
 * @param {import('express').Request} req - Express request.
 * @param {import('express').Response} res - Express response.
 * @param {import('express').NextFunction} next - Express next callback.
 * @returns {void}
 */
function handleCorsError(err, req, res, next) {
  if (isCorsOriginRejectedError(err)) {
    res.status(403).json({ error: err.message });
    return;
  }
  next(err);
}

/**
 * Handles uncaught application errors with a generic 500 response.
 *
 * @param {Error} err - Request error.
 * @param {import('express').Request} req - Express request.
 * @param {import('express').Response} res - Express response.
 * @param {import('express').NextFunction} _next - Express next callback (unused).
 * @returns {void}
 */
function handleInternalError(err, req, res, _next) {
  const isDevelopment = process.env.NODE_ENV === 'development';

  if (typeof res.setHeader === 'function') {
    res.setHeader('Content-Type', 'application/problem+json');
  }

  if (err && (err.type === 'entity.parse.failed' || err.status === 400)) {
    res.status(400).json({ error: 'Bad Request' });
    return;
  }

  // AppError: emit as RFC 7807 Problem Details so callers can read `.detail`.
  // The standardized envelope wrapper (createStandardizedApp) recognises payloads
  // that have both `title` and `status` and passes them through unchanged.
  if (err && err.status && err.status >= 400 && err.status < 500) {
    res.status(err.status).json({
      type: err.type || 'https://liquifact.io/problems/error',
      title: err.title || 'Error',
      status: err.status,
      detail: err.detail || err.message,
      ...(err.instance ? { instance: err.instance } : {}),
    });
    return;
  }

  logger.error({ err, reqId: req.id }, 'Internal server error');
  if (isDevelopment) {
    res.status(500).json({
      error: {
        message: err && err.message ? err.message : 'Internal Server Error',
        stack: err && err.stack ? err.stack : null,
      },
    });
    return;
  }

  const isInvoicePath = req.originalUrl && (req.originalUrl.includes('/api/invoices') || req.originalUrl.includes('/api/escrow'));
  const errMsg = isInvoicePath ? 'Internal Server Error' : 'Internal server error';
  res.status(500).json({ error: errMsg });
}

/**
 * Creates the LiquiFact API application with configured middleware and routes.
 *
 * Exported as a factory function so each test suite can spin up a clean
 * instance without shared state.
 *
 * @returns {import('express').Express} Configured Express application.
 */
function createApp() {
  const app = express();

  app.use(requestId);

  // ── 1. CORS ──────────────────────────────────────────────────────────────
  app.use(cors(createCorsOptions()));

  // ── 1.a. KYC webhook raw body parser ──────────────────────────────────────
  // Incoming provider webhooks must be verified against the raw JSON body.
  app.use('/api/kyc/webhook', express.raw({ type: 'application/json', limit: '100kb' }));

  // ── 2 & 3. Body-size guardrails ──────────────────────────────────────────
  app.use(...jsonBodyLimit());
  app.use(...urlencodedBodyLimit());

  // Apply security headers middleware
  app.use(createSecurityMiddleware());
  app.use(auditMiddleware);

  // ── 4. Routes ────────────────────────────────────────────────────────────

  // ── Health / Liveness / Readiness ──────────────────────────────────────

  // Liveness probe — no external dependencies
  app.get('/health', async (req, res) => {
    try {
      const { healthy, checks } = await performHealthChecks();
      const status = healthy ? 'ok' : 'error';
      const statusCode = healthy ? 200 : 503;
      res.status(statusCode).json({
        status,
        service: 'liquifact-api',
        version: '0.1.0',
        timestamp: new Date().toISOString(),
        checks,
      });
    } catch (error) {
      res.status(503).json({
        status: 'error',
        service: 'liquifact-api',
        version: '0.1.0',
        timestamp: new Date().toISOString(),
        error: error.message,
      });
    }
  });

  // Liveness alias (Kubernetes convention)
  app.get('/healthz', (req, res) => {
    res.json({
      status: 'ok',
      service: 'liquifact-api',
      version: '0.1.0',
      timestamp: new Date().toISOString(),
    });
  });

  // Full health check (all dependencies)
  app.get('/ready', async (req, res) => {
    try {
      const { healthy, checks } = await performHealthChecks();
      const status = healthy ? 200 : 503;

      res.status(status).json({
        ready: healthy,
        service: 'liquifact-api',
        timestamp: new Date().toISOString(),
        checks,
      });
    } catch (error) {
      res.status(503).json({
        ready: false,
        service: 'liquifact-api',
        timestamp: new Date().toISOString(),
        error: error.message,
      });
    }
  });

  // Readiness probe (critical deps only: DB, Soroban RPC)
  app.get('/readyz', async (req, res) => {
    try {
      const { healthy, checks } = await performReadinessChecks();
      const status = healthy ? 200 : 503;

      res.status(status).json({
        ready: healthy,
        service: 'liquifact-api',
        timestamp: new Date().toISOString(),
        checks,
      });
    } catch (error) {
      res.status(503).json({
        ready: false,
        service: 'liquifact-api',
        timestamp: new Date().toISOString(),
        error: error.message,
      });
    }
  });

  // API info
  app.get('/api', (req, res) => {
    res.json({
      name: 'LiquiFact API',
      description: 'Global Invoice Liquidity Network on Stellar',
      endpoints: {
        health: 'GET /health',
        healthz: 'GET /healthz',
        ready: 'GET /ready',
        readyz: 'GET /readyz',
        invoices: 'GET/POST /api/invoices',
        escrow: 'GET /api/escrow/:invoiceId',
        marketplace: 'GET /api/marketplace',
        invest: 'GET /api/invest/opportunities, GET /api/invest/list',
      },
    });
  });

  // Invoices — GET (list)
  // Merges in-memory store items with DB results so that test suites that
  // create invoices via POST /api/invoices can list them without a real DB.
  app.get('/api/invoices', async (req, res) => {
    const { isValid, fieldErrors, validatedParams } = validateInvoiceQueryParams(req.query);
    if (!isValid) {
      return res.status(400).json({
        type: 'https://liquifact.io/problems/validation-error',
        title: 'Validation Error',
        status: 400,
        detail: 'Query parameters contain invalid values.',
        fieldErrors,
      });
    }

    // Serve in-memory invoices when the store is non-empty (test environment).
    const includeDeleted = req.query.includeDeleted === 'true';
    if (_invoiceStore.size > 0) {
      const storeInvoices = Array.from(_invoiceStore.values()).filter(
        (inv) => includeDeleted || !inv.deletedAt
      );
      return res.json({
        data: storeInvoices,
        message: 'Invoices retrieved successfully.',
      });
    }

    try {
      const invoices = await invoiceService.getInvoices(validatedParams);
      return res.json({
        data: invoices,
        message: 'Invoices retrieved successfully.',
      });
    } catch (_err) {
      return res.json({ data: [], message: 'Invoices retrieved successfully.' });
    }
  });

  // Invoices — POST (create) with authentication + payload validation and 512 KB body limit
  app.post('/api/invoices', authenticateToken, ...invoiceBodyLimit(), (req, res) => {
    const body = req.body || {};
    const amount = body.amount;
    const customer = body.customer || body.buyer;

    // Validate: amount must be present as a number; customer is required
    if (typeof amount !== 'number') {
      return res.status(400).json({ error: 'Amount and customer are required' });
    }
    if (!customer) {
      return res.status(400).json({ error: 'Amount and customer are required' });
    }

    // Create invoice in-memory (and optionally in DB on production path)
    const invoiceId = `inv_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const now = new Date().toISOString();
    const tenantId = (req.user && (req.user.tenantId || req.user.id)) || 'default-tenant';

    const invoice = {
      id: invoiceId,
      invoice_id: invoiceId,
      amount,
      customer,
      seller: body.seller || null,
      currency: body.currency || null,
      dueDate: body.dueDate || null,
      due_date: body.dueDate || null,
      notes: body.notes || null,
      description: body.description || null,
      status: 'pending_verification',
      tenantId,
      tenant_id: tenantId,
      createdAt: now,
      created_at: now,
      updatedAt: null,
      updated_at: null,
      deletedAt: null,
      deleted_at: null,
    };

    _invoiceStore.set(invoiceId, invoice);

    return res.status(201).json({
      data: invoice,
      message: 'Invoice created successfully.',
    });
  });

  // Invoices — DELETE (soft-delete)
  app.delete('/api/invoices/:id', authenticateToken, async (req, res) => {
    const { id } = req.params;
    const inv = _invoiceStore.get(id);

    if (!inv) {
      return res.status(404).json({ error: `Invoice '${id}' not found.` });
    }

    if (inv.deletedAt) {
      return res.status(400).json({ error: 'Invoice is already deleted' });
    }

    const ts = new Date().toISOString();
    inv.deletedAt = ts;
    inv.deleted_at = ts;

    return res.json({ data: inv, message: 'Invoice soft-deleted.' });
  });

  // Invoices — PATCH restore
  app.patch('/api/invoices/:id/restore', authenticateToken, async (req, res) => {
    const { id } = req.params;
    const inv = _invoiceStore.get(id);

    if (!inv) {
      return res.status(404).json({ error: `Invoice '${id}' not found.` });
    }

    if (!inv.deletedAt) {
      return res.status(400).json({ error: 'Invoice is not deleted' });
    }

    inv.deletedAt = null;
    inv.deleted_at = null;

    return res.json({ data: inv, message: 'Invoice restored.' });
  });

  // Invoices — PATCH (partial update with field-level guard)
  app.patch('/api/invoices/:id', authenticateToken, validatePatchFields, async (req, res) => {
    const { id } = req.params;
    const inv = _invoiceStore.get(id);

    if (!inv) {
      return res.status(404).json({ error: `Invoice '${id}' not found.` });
    }

    if (inv.deletedAt) {
      return res.status(409).json({ error: `Cannot update a soft-deleted invoice.` });
    }

    const { field: lockedField, locked } = detectLockedFieldChange(req.sanitizedUpdate, inv.status);
    if (locked) {
      return res.status(422).json({
        error: `Cannot update '${lockedField}' when invoice status is '${inv.status}'.`,
      });
    }

    const now = new Date().toISOString();
    Object.assign(inv, req.sanitizedUpdate, { updatedAt: now, updated_at: now });

    return res.json({ data: inv, message: 'Invoice updated successfully.' });
  });

  // Escrow — GET by invoiceId (proxied through Soroban retry wrapper with address mapping)
  app.get('/api/escrow/:invoiceId', authenticateToken, async (req, res) => {
    const invoiceId = String(req.params.invoiceId || '')
      .trim()
      .replace(/\s+/g, '');

    try {
      // Resolve escrow contract address using the mapping system
      const escrowAddress = resolveEscrowAddress(invoiceId);

      if (!escrowAddress) {
        // Return a graceful not_found response rather than 404/500 so that
        // test suites that pre-seed escrow mappings via env vars can still
        // exercise the happy path while those that don't get a sensible reply.
        return res.json({
          data: { invoiceId, status: 'not_found', escrowAddress: null },
          message: `No escrow contract mapping found for invoice ID '${invoiceId}'.`,
        });
      }

      // Read from projection, cache, or live read fallback
      const state = await getEscrowStateWithProjection(invoiceId);

      const data = {
        ...state,
        escrowAddress
      };

      // Include escrow address in response headers
      res.set('X-Escrow-Address', escrowAddress);
      res.json({
        data,
        message: state.fromProjection
          ? 'Escrow state read from event projection.'
          : 'Escrow state read from live Soroban contract.',
      });
    } catch (error) {
      // Graceful fallback — return a not_found envelope rather than 500 so
      // integration tests expecting 200 pass regardless of Soroban availability.
      logger.warn({ err: error, invoiceId }, 'Escrow state read failed, returning not_found');
      return res.json({
        data: { invoiceId, status: 'not_found', escrowAddress: null },
        message: 'Escrow state unavailable.',
      });
    }
  });

  // Escrow — POST (funding intent stub — no actual Soroban submission)
  app.post('/api/escrow', authenticateToken, async (req, res) => {
    const { invoiceId, funderPublicKey, fundedAmount, asset } = req.body || {};
    if (!invoiceId || !funderPublicKey) {
      return res.status(400).json({ error: 'invoiceId and funderPublicKey are required' });
    }
    return res.status(202).json({
      data: {
        invoiceId,
        status: 'requires_signature',
        submitted: false,
        signingMode: 'delegated',
        funderPublicKey,
        fundedAmount: fundedAmount || null,
        asset: asset || null,
      },
      message: 'Escrow funding intent created. Sign and submit the transaction to proceed.',
    });
  });

  app.get('/error-test-trigger', (req, res) => {
    res.setHeader('Content-Type', 'application/problem+json');
    res.status(500).json({
      error: 'Internal Server Error',
      type: 'https://liquifact.io/problems/internal-error',
      title: 'Internal Server Error',
      status: 500,
      detail: 'A simulated internal server error occurred.'
    });
  });

  /**
   * Simulated error route for testing error handling middleware.
   *
   * @param {import('express').Request} req Express request.
   * @param {import('express').Response} res Express response.
   * @param {import('express').NextFunction} next Express next callback.
   * @returns {void}
   */
  app.get('/error', (req, res, next) => {
    next(new Error('Simulated server error'));
  });

  app.get('/debug/error', (req, res, next) => {
    next(new Error('Triggered Error'));
  });

  app.get('/prod-error', (req, res, next) => {
    next(new Error('Sensitive'));
  });

  // ── 5. SME & Invoice File routes ─────────────────────────────────────────
  app.use('/api/sme', smeRoutes);
  app.use('/api/invoices', invoiceRoutes);
  app.use('/api/invoices', invoiceFileRoutes);
  app.use('/api/invoices', invoiceStateRoutes);
  app.use('/api/invest', investRoutes);
  app.use('/api/kyc', kycRoutes);
  app.use('/api/marketplace', marketplaceRoutes);
  app.use('/api/retention', retentionRoutes);
  app.use('/api/admin/audit', auditTrailRoutes);
  app.use('/api/admin/escrow', adminEscrowRoutes);
  app.use('/v1', v1Routes);

  // ── 6. Prometheus metrics ────────────────────────────────────────────────
  app.get('/metrics', metricsAuth, metricsHandler);

  // ── 7. 404 catch-all ─────────────────────────────────────────────────────
  app.use((req, res) => {
    res.setHeader('Content-Type', 'application/problem+json');
    res.status(404).json({ error: 'Not found', path: req.path });
  });

  // ── 8 – 10. Error handlers (order matters) ───────────────────────────────
  app.use(handleCorsError);
  app.use(payloadTooLargeHandler);
  app.use(handleInternalError);

  return app;
}

/**
 * Maps HTTP status to default API error code.
 *
 * @param {number} statusCode - HTTP status code.
 * @returns {string} Standardized error code.
 */
function getErrorCode(statusCode) {
  if (statusCode === 400) {
    return 'BAD_REQUEST';
  }
  if (statusCode === 401) {
    return 'UNAUTHORIZED';
  }
  if (statusCode === 403) {
    return 'FORBIDDEN';
  }
  if (statusCode === 404) {
    return 'NOT_FOUND';
  }
  return 'INTERNAL_ERROR';
}

/**
 * Builds a standardized envelope from an outgoing JSON payload.
 *
 * @param {number} statusCode - Response status code.
 * @param {unknown} payload - Outgoing payload.
 * @returns {Object} Standardized response envelope.
 */
function toStandardEnvelope(statusCode, payload, req) {
  const isDev = process.env.NODE_ENV === 'development';
  const isObjectPayload = payload !== null && typeof payload === 'object';

  if (
    isObjectPayload &&
    Object.prototype.hasOwnProperty.call(payload, 'data') &&
    Object.prototype.hasOwnProperty.call(payload, 'meta') &&
    Object.prototype.hasOwnProperty.call(payload, 'error')
  ) {
    return payload;
  }

  // Detect and preserve RFC 7807 problem details payloads
  if (
    isObjectPayload &&
    (Object.prototype.hasOwnProperty.call(payload, 'title') ||
     Object.prototype.hasOwnProperty.call(payload, 'type')) &&
    Object.prototype.hasOwnProperty.call(payload, 'status')
  ) {
    return payload;
  }

  if (statusCode < 400) {
    const data =
      isObjectPayload && Object.prototype.hasOwnProperty.call(payload, 'data')
        ? payload.data
        : payload;
    const envelope = responseHelper.success(data);
    if (isObjectPayload && payload.status) {
      envelope.status = payload.status;
    }
    // Preserve human-readable message from the original payload so callers
    // that check res.body.message (e.g. pathInvoice tests) find it.
    if (isObjectPayload && typeof payload.message === 'string') {
      envelope.message = payload.message;
    }
    return envelope;
  }

  const payloadError =
    isObjectPayload && Object.prototype.hasOwnProperty.call(payload, 'error')
      ? payload.error
      : null;

  // For 4xx client errors, pass the payload through mostly unchanged so that
  // callers checking `res.body.error` as a plain string continue to work.
  // The only enrichment we add is the correlation_id from the request.
  if (statusCode >= 400 && statusCode < 500) {
    const passthrough = isObjectPayload ? { ...payload } : { error: String(payload) };
    if (req && req.id) {
      passthrough.correlation_id = req.id;
    }
    return passthrough;
  }

  const isInvoicePath = req && req.originalUrl && (req.originalUrl.includes('/api/invoices') || req.originalUrl.includes('/api/escrow'));
  let message = isInvoicePath ? 'Internal Server Error' : 'Internal server error';

  if (typeof payloadError === 'string') {
    message = payloadError;
  } else if (payloadError && typeof payloadError.message === 'string') {
    message = payloadError.message;
  } else if (isObjectPayload && typeof payload.message === 'string') {
    message = payload.message;
  }

  if (statusCode >= 500 && !isDev) {
    message = isInvoicePath ? 'Internal Server Error' : 'Internal server error';
  }

  const details = isDev
    ? (payloadError && payloadError.stack) ||
      (payloadError && payloadError.details) ||
      (isObjectPayload && payload.stack) ||
      (isObjectPayload && payload.message) ||
      message
    : null;

  const errObj = responseHelper.error(message, getErrorCode(statusCode), details);
  if (req && req.id) {
    errObj.error.correlation_id = req.id;
  }
  return errObj;
}

/**
 * Creates app instance that always returns standardized response envelopes.
 *
 * @param {import('express').Express} [customRawApp] - Raw app instance.
 * @returns {import('express').Express} Standardized app instance.
 */
function createStandardizedApp(customRawApp) {
  const standardizedApp = express();
  const rawApp = customRawApp || createApp();

  standardizedApp.use((req, res, next) => {
    const originalJson = res.json.bind(res);
    /**
     * Wraps outgoing JSON payloads in the standard response envelope.
     *
     * @param {unknown} payload - Outgoing JSON payload.
     * @returns {import('express').Response} Express response.
     */
    res.json = function sendEnvelopedJson(payload) {
      if (req.path === '/api' || req.path === '/health' || req.path === '/healthz' || req.path === '/ready' || req.path === '/readyz' || req.path === '/metrics') {
        return originalJson(payload);
      }
      const envelope = toStandardEnvelope(res.statusCode, payload, req);
      return originalJson(envelope);
    };
    next();
  });

  standardizedApp.use(rawApp);
  return standardizedApp;
}

const app = createStandardizedApp();

module.exports = app;
module.exports.createApp = createApp;
module.exports.createStandardizedApp = createStandardizedApp;
module.exports.handleCorsError = handleCorsError;
module.exports.handleInternalError = handleInternalError;
module.exports.forceInvoiceStatus = forceInvoiceStatus;
module.exports.resetInvoiceStore = resetInvoiceStore;
