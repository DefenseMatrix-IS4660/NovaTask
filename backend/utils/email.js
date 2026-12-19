import nodemailer from 'nodemailer';

export const validateEmailConfiguration = () => {
  const hasSmtpConfig = Boolean(
    process.env.SMTP_HOST &&
    process.env.SMTP_PORT &&
    process.env.SMTP_USER &&
    process.env.SMTP_PASS
  );
  const etherealAllowed =
    process.env.ALLOW_ETHEREAL === 'true' &&
    process.env.NODE_ENV === 'development' &&
    !process.env.VERCEL;

  if (hasSmtpConfig || etherealAllowed) return;

  if (
    process.env.NODE_ENV !== 'test' &&
    (process.env.NODE_ENV === 'production' || process.env.VERCEL)
  ) {
    throw new Error('SMTP configuration is required in production');
  }
};

export const sendEmail = async (options) => {
  let transporter;

  const hasSmtpConfig = Boolean(
    process.env.SMTP_HOST &&
    process.env.SMTP_PORT &&
    process.env.SMTP_USER &&
    process.env.SMTP_PASS
  );
  const isVercel = Boolean(process.env.VERCEL);
  const allowEthereal =
    process.env.ALLOW_ETHEREAL === 'true' &&
    process.env.NODE_ENV === 'development' &&
    !isVercel;

  if (hasSmtpConfig) {
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number.parseInt(process.env.SMTP_PORT, 10),
      secure: process.env.SMTP_SECURE === 'true' || Number.parseInt(process.env.SMTP_PORT || '587', 10) === 465,
      requireTLS: process.env.SMTP_SECURE !== 'true',
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
      },
    });
  } else if (allowEthereal) {
    const testAccount = await nodemailer.createTestAccount();
    transporter = nodemailer.createTransport({
      host: 'smtp.ethereal.email',
      port: 587,
      secure: false,
      requireTLS: true,
      auth: {
        user: testAccount.user,
        pass: testAccount.pass,
      },
    });
  } else {
    throw new Error('SMTP configuration is unavailable');
  }

  const mailOptions = {
    from: `"NovaTask" <${process.env.SMTP_FROM || process.env.SMTP_USER}>`,
    to: options.email,
    subject: options.subject,
    html: options.html,
  };

  await transporter.sendMail(mailOptions);
  return { success: true };
};
