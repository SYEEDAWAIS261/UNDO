'use strict';

const { HandlerRegistry, createMemoryLedger } = require('./registry');
const { createMongooseHandler } = require('./mongoose-handler');
const { createMongoLedger, createMongoOutbox, supportsTransactions, runInTransaction } = require('./mongo-store');
const { createMongooseTracker } = require('./mongoose-tracker');

module.exports.HandlerRegistry = HandlerRegistry;
module.exports.createMemoryLedger = createMemoryLedger;
module.exports.createMongooseHandler = createMongooseHandler;
module.exports.createMongoLedger = createMongoLedger;
module.exports.createMongoOutbox = createMongoOutbox;
module.exports.createMongooseTracker = createMongooseTracker;
module.exports.supportsTransactions = supportsTransactions;
module.exports.runInTransaction = runInTransaction;
