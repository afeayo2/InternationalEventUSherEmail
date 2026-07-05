require('dotenv').config();
const express = require('express');
const nodemailer = require('nodemailer');
const mongoose = require('mongoose');
const path = require('path');

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const API_KEY = process.env.MAIL_API_KEY;
const ADMIN_PASSWORD = process.env.ADMIN_BROADCAST_PASSWORD;
const BATCH_SIZE = Number(process.env.BATCH_SIZE) || 40;
const BATCH_DELAY_MS = Number(process.env.BATCH_DELAY_MS) || 4000;

// Connect to the SAME MongoDB your main app uses, so this service can
// pull the list of registered users on its own.
mongoose.connect(process.env.MONGO_URI)
    .then(() => console.log('Mailer service connected to MongoDB'))
    .catch((err) => console.error('MongoDB connection failed:', err.message));

// `strict: false` + explicit collection name so we read whatever fields
// exist on your real User documents without needing to duplicate the
// exact schema from the main app.
const userSchema = new mongoose.Schema({}, { strict: false, collection: 'users' });
const User = mongoose.model('BroadcastUser', userSchema);

// SMTP transporter — point this at any provider that lets you send mail
// (Gmail App Password, Zoho, SendGrid SMTP, Mailgun SMTP, your existing
// appsuite.cloud account, etc.)
const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT) || 465,
    secure: true, // true for port 465, false for 587
    auth: {
        user: process.env.EMAIL_USER,
        pass: process.env.EMAIL_PASS
    }
});

// Verify SMTP creds on boot so you see problems immediately in the logs
transporter.verify((err) => {
    if (err) console.error('SMTP connection failed:', err.message);
    else console.log('SMTP connection ready');
});

function buildWelcomeEmailHtml({ name, userId }) {
    const whatsappLink = process.env.WHATSAPP_LINK;
    const flyerLink = `${process.env.MAIN_SITE_URL}/flyer/${userId}`;

    return `
    <div style="background-color:#000; padding:40px 20px; font-family:'Arial', sans-serif;">
      <div style="max-width:480px; margin:0 auto; background-color:#333; border-radius:10px; overflow:hidden; box-shadow:0 0 15px rgba(0,0,0,0.5);">
        <div style="background-color:#000; padding:24px; text-align:center;">
          <img src="https://res.cloudinary.com/dlvurzdlr/image/upload/v1775547835/ICEU_small_moxvrc.png" alt="logo" height="45" />
        </div>
        <div style="padding:32px 28px; color:#fff; text-align:center;">
          <h1 style="color:#D4AF37; margin:0 0 12px; font-size:24px;">You're Registered! 🎉</h1>
          <p style="margin:0 0 20px; line-height:1.6; color:#e5e5e5;">
            Hi ${name}, thanks for registering with <strong>Event Ushers Conference</strong>.
            We're excited to have you with us — here's how to get ready.
          </p>

          <a href="${whatsappLink}"
             style="display:inline-block; background-color:#25D366; color:#fff; text-decoration:none;
                    padding:12px 24px; border-radius:6px; font-weight:bold; margin-bottom:16px;">
            Join our WhatsApp Group
          </a>
          <br/>
         <a href="https://international-event-usher-s-conference.onrender.com/flyer.html"
             style="display:inline-block; background-color:#D4AF37; color:#000; text-decoration:none;
                    padding:12px 24px; border-radius:6px; font-weight:bold; margin-top:8px;">
            Generate Your Flyer
          </a>

          <p style="margin-top:28px; font-size:13px; color:#aaa;">
            If you didn't register for this event, you can safely ignore this email.
          </p>
        </div>
      </div>
    </div>
  `;
}

// POST /api/send-welcome-email
// Header: x-api-key: <MAIL_API_KEY>
// Body: { name, email, tel, userId }
app.post('/api/send-welcome-email', async (req, res) => {
    const key = req.headers['x-api-key'];
    if (!API_KEY || key !== API_KEY) {
        return res.status(401).json({ message: 'Unauthorized' });
    }

    const { name, email, userId } = req.body;
    if (!name || !email || !userId) {
        return res.status(400).json({ message: 'name, email and userId are required' });
    }

    try {
        await transporter.sendMail({
            from: `"Event Ushers Conference" <${process.env.EMAIL_USER}>`,
            to: email,
            subject: 'Registration Successful — Join the Group & Get Your Flyer 🎫',
            html: buildWelcomeEmailHtml({ name, userId })
        });

        return res.status(200).json({ message: 'Email sent' });
    } catch (error) {
        console.error('Failed to send email:', error);
        return res.status(500).json({ message: 'Failed to send email' });
    }
});

function buildBroadcastHtml({ name, message }) {
    return `
    <div style="background-color:#000; padding:40px 20px; font-family:'Arial', sans-serif;">
      <div style="max-width:480px; margin:0 auto; background-color:#333; border-radius:10px; overflow:hidden; box-shadow:0 0 15px rgba(0,0,0,0.5);">
        <div style="background-color:#000; padding:24px; text-align:center;">
          <img src="https://res.cloudinary.com/dlvurzdlr/image/upload/v1775547835/ICEU_small_moxvrc.png" alt="logo" height="45" />
        </div>
        <div style="padding:32px 28px; color:#fff;">
          <p style="margin:0 0 16px; color:#e5e5e5;">Hi ${name || 'there'},</p>
          <div style="line-height:1.6; color:#e5e5e5; white-space:pre-line;">${message}</div>
        </div>
      </div>
    </div>
  `;
}

function chunkArray(arr, size) {
    const chunks = [];
    for (let i = 0; i < arr.length; i += size) chunks.push(arr.slice(i, i + size));
    return chunks;
}

// Sends `subject`/`message` to every user with a non-empty email, in
// batches of BATCH_SIZE with a pause between batches. A bad/invalid
// address just gets logged and skipped — it never stops the run.
async function sendBroadcast({ subject, message }) {
    const users = await User.find({ email: { $exists: true, $ne: '' } }).lean();
    const batches = chunkArray(users, BATCH_SIZE);

    let sent = 0;
    let failed = 0;
    const failedEmails = [];

    console.log(`Starting broadcast to ${users.length} users in ${batches.length} batch(es) of up to ${BATCH_SIZE}`);

    for (let i = 0; i < batches.length; i++) {
        const batch = batches[i];

        const results = await Promise.allSettled(
            batch.map((user) =>
                transporter.sendMail({
                    from: `"Event Ushers Conference" <${process.env.EMAIL_USER}>`,
                    to: user.email,
                    subject,
                    html: buildBroadcastHtml({ name: user.name, message })
                })
            )
        );

        results.forEach((result, idx) => {
            if (result.status === 'fulfilled') {
                sent++;
            } else {
                failed++;
                failedEmails.push(batch[idx].email);
                console.error(`Failed to send to ${batch[idx].email}:`, result.reason.message);
            }
        });

        console.log(`Batch ${i + 1}/${batches.length} done — ${sent} sent so far, ${failed} failed so far`);

        // Pause between batches so we don't hammer the SMTP provider
        if (i < batches.length - 1) {
            await new Promise((resolve) => setTimeout(resolve, BATCH_DELAY_MS));
        }
    }

    console.log(`Broadcast complete: ${sent} sent, ${failed} failed`);

    // Send yourself a summary so you know it's done without watching logs
    try {
        await transporter.sendMail({
            from: `"Mailer Service" <${process.env.EMAIL_USER}>`,
            to: process.env.EMAIL_USER,
            subject: `Broadcast finished: ${sent} sent / ${failed} failed`,
            text: `Subject: ${subject}\n\nFailed addresses:\n${failedEmails.join('\n') || 'none'}`
        });
    } catch (err) {
        console.error('Failed to send summary email:', err.message);
    }

    return { sent, failed, failedEmails };
}

// Programmatic endpoint — call this from anywhere with the API key.
// Responds immediately (202) and processes in the background so the
// request never times out waiting on hundreds of emails.
app.post('/api/broadcast-email', (req, res) => {
    const key = req.headers['x-api-key'];
    if (!API_KEY || key !== API_KEY) {
        return res.status(401).json({ message: 'Unauthorized' });
    }

    const { subject, message } = req.body;
    if (!subject || !message) {
        return res.status(400).json({ message: 'subject and message are required' });
    }

    res.status(202).json({ message: 'Broadcast started. You will get a summary email when it finishes.' });

    sendBroadcast({ subject, message }).catch((err) => {
        console.error('Broadcast run failed unexpectedly:', err);
    });
});

// Simple browser form so you can just type a subject + message and hit
// send, without needing Postman or the API key. Protected by a password
// (set ADMIN_BROADCAST_PASSWORD in your .env).
app.get('/admin/broadcast', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'broadcast.html'));
});

app.post('/admin/broadcast', (req, res) => {
    const { password, subject, message } = req.body;

    if (!ADMIN_PASSWORD || password !== ADMIN_PASSWORD) {
        return res.status(401).send('Incorrect password.');
    }
    if (!subject || !message) {
        return res.status(400).send('Subject and message are required.');
    }

    res.send(`
        <div style="font-family:Arial, sans-serif; background:#000; color:#fff; padding:40px; text-align:center;">
          <h2 style="color:#D4AF37;">Broadcast started 🎉</h2>
          <p>Sending to everyone in the database, ${BATCH_SIZE} at a time. You'll get a summary email at ${process.env.EMAIL_USER} when it's done.</p>
          <a href="/admin/broadcast" style="color:#D4AF37;">Send another</a>
        </div>
    `);

    sendBroadcast({ subject, message }).catch((err) => {
        console.error('Broadcast run failed unexpectedly:', err);
    });
});

app.get('/', (req, res) => {
    res.send('Mailer service is running');
});

const PORT = process.env.PORT || 4000;
app.listen(PORT, () => console.log(`Mailer service listening on port ${PORT}`));
