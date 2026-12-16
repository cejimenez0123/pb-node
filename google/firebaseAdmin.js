

const admin = require('firebase-admin');

const serviceAccount = {
  type: process.env.G_SERVICE_TYPE,
  project_id: process.env.G_PROJECT_ID,
  private_key_id: process.env.G_PRIVATE_KEY_ID,
  private_key: process.env.G_PRIVATE_KEY
    .replace(/^"|"$/g, '')  // strip surrounding quotes
    .replace(/\\n/g, '\n'), // convert escaped newlines
  client_email: process.env.G_CLIENT_EMAIL,
  client_id: process.env.G_CLIENT_ID,
  auth_uri: process.env.G_AUTH_URI,
  token_uri: process.env.G_TOKEN_URI,
  auth_provider_x509_cert_url: process.env.G_AUTH_PROV_CERT_URL,
  client_x509_cert_url: process.env.G_CERT_URL,
  universe_domain: process.env.G_UNIVERSE_DOMAIN,
};

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
  });
}

module.exports = admin;