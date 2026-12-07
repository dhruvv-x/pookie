const { getDefaultConfig } = require('expo/metro-config');

// Expo SDK 52+ configures Metro for monorepos (watchFolders, node_modules lookup) by itself.
module.exports = getDefaultConfig(__dirname);
