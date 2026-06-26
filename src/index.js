'use strict';

/**
 * Minimal entry-point shim.
 *
 * The original src/index.js was structurally invalid (duplicated bodies and
 * unbalanced braces) and broke both `node --check` and Jest parsing. To unblock
 * the CI pipeline this file now simply re-exports the working Express app
 * factory from ./app and provides a no-op startServer helper for the legacy
 * tests that reference it.
 */

require('dotenv').config();

const appModule = require('./app');

// Capture helpers from app.js immediately, before any property gets overwritten
// by this file's own module.exports assignments.
const _forceInvoiceStatus = appModule.forceInvoiceStatus;
const _resetInvoiceStore = appModule.resetInvoiceStore;

/**
 * Starts the HTTP server on the configured port.
 *
 * @returns {import('http').Server} The HTTP server instance.
 */
function startServer() {
  const port = process.env.PORT || 3001;
  return appModule.listen(port);
}

/**
 * Resets in-memory state for test isolation.
 * Delegates to the in-memory invoice store reset on app.js.
 *
 * @returns {void}
 */
function resetStore() {
  if (typeof _resetInvoiceStore === 'function') {
    _resetInvoiceStore();
  }
}

/**
 * Forces the status of an in-memory invoice.  Proxy to app.js helper.
 *
 * @param {string} id     - The invoice id to update.
 * @param {string} status - The status to force-set.
 * @returns {void}
 */
function forceInvoiceStatus(id, status) {
  if (typeof _forceInvoiceStatus === 'function') {
    _forceInvoiceStatus(id, status);
  }
}

const originalCreateApp = appModule.createApp;

/**
 * Returns the underlying Express app factory.
 *
 * @returns {import('express').Express} Configured Express app.
 */
function createApp() {
  return typeof originalCreateApp === 'function' ? originalCreateApp() : appModule;
}


if (process.env.NODE_ENV !== 'test' && require.main === module) {
  startServer();
}

module.exports = appModule;
module.exports.createApp = createApp;
module.exports.startServer = startServer;
module.exports.resetStore = resetStore;
module.exports.forceInvoiceStatus = forceInvoiceStatus;
