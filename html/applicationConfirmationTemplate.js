// confirmationEmails.js
const jwt = require("jsonwebtoken");
const footer = require("./footer");
const escapeHtml = require("../utils/escapeHtml");

function baseStyles() {
  return `
    margin:0; padding:0; font-family: 'Open Sans', Arial, sans-serif; background-color:#E6F2E6;
  `;
}

function cardTableOpen() {
  return `
    <table align="center" width="600" cellpadding="0" cellspacing="0" role="presentation"
      style="margin:20px auto; background:#ffffff; border-radius:8px;">
      <tr>
        <td style="padding:32px 32px 24px 32px;">
  `;
}

function cardTableClose() {
  return `
        </td>
      </tr>
    </table>
  `;
}

function h1(text) {
  return `<h1 style="margin:0 0 16px 0; font-family:'Lora', serif; font-size:26px; color:#2F4F2F;">${text}</h1>`;
}

function h2(text) {
  return `<h2 style="margin:24px 0 12px 0; font-family:'Montserrat', Arial, sans-serif; font-size:20px; color:#3D6B47;">${text}</h2>`;
}

function p(text) {
  return `<p style="margin:0 0 14px 0; font-size:16px; color:#4A604A; line-height:1.6;">${text}</p>`;
}

function cta(href, label) {
  return `
    <table role="presentation" cellpadding="0" cellspacing="0" style="margin:18px 0 8px 0;">
      <tr>
        <td align="left" bgcolor="#3D6B47" style="border-radius:5px;">
          <a href="${href}"
            style="display:inline-block; padding:12px 18px; color:#ffffff; text-decoration:none; font-weight:600; font-family:'Montserrat', Arial, sans-serif;">
            ${label}
          </a>
        </td>
      </tr>
    </table>
  `;
}



/**
 * 1) Application Confirmation Email
 * Sent right after a user applies.
 */

module.exports = function applicationConfirmationTemplate(user = {}, opts = {}) {
  const name = user?.preferredName || user?.profile?.username || user?.name || "there";
  const calendarUrl = `${process.env.DOMAIN}/events`;

  const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Your Plumbum Application</title>
</head>

<body style="${baseStyles()}">

  ${cardTableOpen()}

    ${h2("APPLICATION RECEIVED")}

    ${h1(`Thanks for applying, ${escapeHtml(name)}!`)}

    ${p("We’re glad you’re interested in being part of Plumbum.")}

    ${p("Your application has been received and is currently under review. We take care in building a thoughtful, supportive community of people who want to create, connect, and share ideas.")}

    ${h2("What happens next?")}

    ${p("Our team will review your application and send you another email when there’s an update. You don’t need to do anything else right now.")}

    ${cta(calendarUrl, "Explore Upcoming Events")}

    ${p("In the meantime, if you made a typo or want to add something to your application, just reply to this email. We actually read these.")}

    ${p("Thanks for your patience and for wanting to be part of this.")}

    ${p("With care,")}

    ${p("<strong>Plumbum Team</strong>")}

  ${cardTableClose()}

  ${footer({})}

</body>
</html>
  `;

  return {
    from: `Plumbum <${process.env.pbEmail}>`,
    to: user.email,
    subject: "We received your Plumbum application 💌",
    html
  };
};
