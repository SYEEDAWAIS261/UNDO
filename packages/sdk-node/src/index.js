'use strict';

const { Undo } = require('./client');
const { UndoError, UndoConfigError, UndoValidationError, UndoApiError, UndoNetworkError } = require('./errors');
const { verifyWebhook } = require('./webhooks');
const { SDK_VERSION } = require('./version');
const {
  createMongooseHandler, createMongooseTracker, createMongoOutbox, createMongoLedger, createMemoryLedger,
} = require('@undo/integration-core');

module.exports.Undo = Undo;
/** This SDK's version, for logs and support requests. */
module.exports.version = SDK_VERSION;
module.exports.UndoError = UndoError;
module.exports.UndoConfigError = UndoConfigError;
module.exports.UndoValidationError = UndoValidationError;
module.exports.UndoApiError = UndoApiError;
module.exports.UndoNetworkError = UndoNetworkError;
module.exports.verifyWebhook = verifyWebhook;
module.exports.createMongooseHandler = createMongooseHandler;
module.exports.createMongooseTracker = createMongooseTracker;
module.exports.createMongoOutbox = createMongoOutbox;
module.exports.createMongoLedger = createMongoLedger;
module.exports.createMemoryLedger = createMemoryLedger;
