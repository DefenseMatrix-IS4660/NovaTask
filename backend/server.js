import 'dotenv/config';
import express from 'express';

import dns from 'dns';
dns.setServers(['8.8.8.8', '8.8.4.4']);

import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import cookieParser from 'cookie-parser';
import { signingKeys } from './config/secrets.js';
import connectDB from './config/db.js';
import { errorHandler, ErrorResponse } from './middleware/errorMiddleware.js';
import { apiLimiter } from './middleware/rateLimiter.js';
import { requireAuthUnlessPublic } from './config/publicRoutes.js';
import { validateEmailConfiguration } from './utils/email.js';
import { getOtpHmacKey } from './controllers/authController.js';

if (process.env.NODE_ENV !== 'test') {
  if (process.env.NODE_ENV === 'production' || process.env.VERCEL) {
    validateEmailConfiguration();
  }
  getOtpHmacKey();
}

// Route files
import authRoutes from './routes/authRoutes.js';
import taskRoutes from './routes/taskRoutes.js';
import userRoutes from './routes/userRoutes.js';
import voiceRoutes from './routes/voiceRoutes.js';

// Fail before connecting to MongoDB, starting a listener or exporting the Vercel app.
signingKeys();
await connectDB();

import passport from './config/passport.js';

const app = express();

// Ensure DB connection is alive for every request (especially for Serverless environments)
app.use(async (req, res, next) => {
  try {
    await connectDB();
  } catch (err) {
    console.error('Database connection middleware error:', err);
  }
  next();
});

// Trust proxy for Vercel / reverse proxies
app.set('trust proxy', 1);

// Initialize Passport
app.use(passport.initialize());

// Security Headers
app.use(helmet());

// Cookie parser
app.use(cookieParser());

// CORS config
const corsOptions = {
  origin: process.env.CLIENT_URL || 'http://localhost:5173',
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
};
app.use(cors(corsOptions));

// Body parser
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Dev logging middleware
if (process.env.NODE_ENV !== 'production') {
  app.use(morgan('dev'));
}

// Apply rate limiter and default-deny auth guard to general api routes
app.use('/api/', apiLimiter);
app.use('/api', requireAuthUnlessPublic);

// Mount routers
app.use('/api/auth', authRoutes);
app.use('/api/tasks', taskRoutes);
app.use('/api/users', userRoutes);
app.use('/api/voice', voiceRoutes);
// ISP-03 3.2: routes are mounted only under /api so every route passes the same middleware and limiter

// Root API Status Check
app.get('/', (req, res) => {
  res.json({ status: 'healthy', api: 'NovaTask API Workspace', version: '1.0.0' });
});

// Catch-all 404 handler
app.use((req, res, next) => {
  next(new ErrorResponse(`Route not found: ${req.originalUrl}`, 404));
});

// Global Error Handler
app.use(errorHandler);

// Export app for Vercel serverless functions
export default app;

// Only start listener when running directly (not imported by Vercel)
if (!process.env.VERCEL) {
  const PORT = process.env.PORT || 5000;

  const server = app.listen(PORT, () => {
    console.log(`Server running in ${process.env.NODE_ENV || 'development'} mode on port ${PORT}`);
  });

  // Handle unhandled promise rejections
  process.on('unhandledRejection', (err, promise) => {
    console.log(`Error: ${err.message}`);
    // Close server & exit process
    server.close(() => process.exit(1));
  });
}
