// Expo passes the contents of app.json in as `config`. Only one thing changes here:
// on EAS Build the git-ignored google-services.json arrives as the file variable GOOGLE_SERVICES_JSON;
// on this PC the local file is used. Nothing secret is written in this file.
module.exports = ({ config }) => ({
  ...config,
  android: {
    ...config.android,
    googleServicesFile: process.env.GOOGLE_SERVICES_JSON ?? './google-services.json',
  },
});
