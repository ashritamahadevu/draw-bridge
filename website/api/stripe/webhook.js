const { createLicenseHandler } = require("../../license/http");
module.exports = createLicenseHandler("webhook");
module.exports.config = { api: { bodyParser: false } };
