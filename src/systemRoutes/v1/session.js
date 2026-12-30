const loginRoute = require("./routes/login.js");
const logoutRoute = require("./routes/logout.js");
const refreshAccessTokenRoute = require("./routes/refreshAccessToken.js");
const sessionRoute = require("./routes/session.js");
const connectionSettingsRoute = require("./routes/connectionSettings.js");
const connectionTestRoute = require("./routes/connectionTest.js");
const getUserDataRoute = require("./routes/getUserData.js");
const magicLinkRoute = require("./routes/magicLink.js");
const reauthenticationRoute = require("./routes/reauthentication.js");

async function login(req, res, next) {
  return loginRoute(req, res, next);
}

async function logout(req, res, next) {
  return logoutRoute(req, res, next);
}

async function refreshAccessToken(req, res, next) {
  return refreshAccessTokenRoute(req, res, next);
}
async function session(req, res, next) {
  return sessionRoute(req, res, next);
}

async function connectionSettings(req, res, next) {
  return connectionSettingsRoute(req, res, next);
}

async function connectionTest(req, res, next) {
  return connectionTestRoute(req, res, next);
}

async function getUserData(req, res, next) {
  return getUserDataRoute(req, res, next);
}

async function magicLinkConfirm(req, res, next) {
  return magicLinkRoute.magicLinkConfirm(req, res, next);
}

async function magicLinkConsume(req, res, next) {
  return magicLinkRoute.magicLinkConsume(req, res, next);
}

async function assurance(req, res, next) {
  return reauthenticationRoute.assurance(req, res, next);
}

async function reauthenticateOptions(req, res, next) {
  return reauthenticationRoute.reauthenticateOptions(req, res, next);
}

async function reauthenticate(req, res, next) {
  return reauthenticationRoute.reauthenticate(req, res, next);
}

module.exports = {
  login,
  magicLinkConfirm,
  magicLinkConsume,
  assurance,
  reauthenticate,
  reauthenticateOptions,
  logout,
  refreshAccessToken,
  session,
  connectionSettings,
  connectionTest,
  getUserData,
};
