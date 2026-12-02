'use strict';

// Rule registry. Step 2 adds rail rules, Step 3 adds bus rules.
const feedStale = require('./system/feedStale');

module.exports = [feedStale];
