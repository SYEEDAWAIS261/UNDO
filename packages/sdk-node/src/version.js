'use strict';

/**
 * The SDK's release version: the only place it is written. The release build stamps it into the
 * package, and the release workflow refuses a tag that does not match it.
 */
const SDK_VERSION = '1.0.0-rc.1';

/**
 * Sent with every request. The first part keeps the form "undo-sdk-node/<version>" that earlier SDKs
 * sent, so servers and logs that read it go on working; the Node.js version follows after a space.
 */
const USER_AGENT = `undo-sdk-node/${SDK_VERSION} node/${process.versions.node}`;

module.exports = { SDK_VERSION, USER_AGENT };
