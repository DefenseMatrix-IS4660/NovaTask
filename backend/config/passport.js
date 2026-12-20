import passport from 'passport';
import { Strategy as GoogleStrategy } from 'passport-google-oauth20';
import mongoose from 'mongoose';
import User from '../models/User.js';
import UserSettings from '../models/UserSettings.js';
import ActivityLog from '../models/ActivityLog.js';
import * as mockStore from '../utils/mockStore.js';
import { recordSecurityEvent } from '../utils/securityEvent.js';

const isGoogleEmailVerified = (profile) => {
  const primaryEmail = profile?.emails?.[0];
  return primaryEmail?.verified === true || profile?._json?.email_verified === true;
};

export const verifyGoogleProfile = async (accessToken, refreshToken, profile, done) => {
  try {
    const primaryEmail = profile?.emails?.[0];
    const email = primaryEmail ? primaryEmail.value : null;
    const name = profile?.displayName || profile?.name?.givenName || 'Google User';
    const googleId = profile?.id;
    const avatar = profile?.photos?.[0] ? profile.photos[0].value : '';

    if (!googleId) {
      return done(null, false, { message: 'No Google ID returned from Google' });
    }

    if (!email) {
      return done(null, false, { message: 'No email returned from Google' });
    }

    const normalizedEmail = email.toLowerCase();
    const isDbConnected = mongoose.connection.readyState === 1;

    // 1. Find returning user by Google ID first
    let user = isDbConnected
      ? await User.findOne({ googleId })
      : await mockStore.findUserByGoogleId(googleId);

    if (user) {
      return done(null, user);
    }

    // 2. Otherwise check by email to reject Google ID mismatch or link an unlinked account
    user = isDbConnected
      ? await User.findOne({ email: normalizedEmail })
      : await mockStore.findUserByEmail(normalizedEmail);

    if (user) {
      if (user.googleId && user.googleId !== googleId) {
        await recordSecurityEvent({
          eventType: 'google_id_mismatch',
          reason: 'google_id_mismatch',
          userId: user._id,
          route: '/api/auth/google/callback',
        });
        return done(null, false, { message: 'Google account mismatch for this email' });
      }

      if (!isGoogleEmailVerified(profile)) {
        await recordSecurityEvent({
          eventType: 'oauth_unverified_email',
          reason: 'unverified_google_email_link',
          userId: user._id,
          route: '/api/auth/google/callback',
        });
        return done(null, false, { message: 'Google email is not verified' });
      }

      user.googleId = googleId;
      user.isVerified = true;
      if (isDbConnected) {
        await user.save();
      } else {
        await mockStore.saveUser(user);
      }
      return done(null, user);
    }

    // 3. Create new user only when Google reports a verified email
    if (!isGoogleEmailVerified(profile)) {
      await recordSecurityEvent({
        eventType: 'oauth_unverified_email',
        reason: 'unverified_google_email_register',
        route: '/api/auth/google/callback',
      });
      return done(null, false, { message: 'Google email is not verified' });
    }

    if (isDbConnected) {
      user = await User.create({
        name,
        email: normalizedEmail,
        googleId,
        isVerified: true,
        avatar,
      });
      await UserSettings.create({ user: user._id });
      await ActivityLog.create({
        user: user._id,
        action: 'user_login',
        details: 'User registered and logged in via Google OAuth.',
      });
    } else {
      user = await mockStore.createUser({
        name,
        email: normalizedEmail,
        googleId,
        isVerified: true,
        avatar,
      });
      await mockStore.getSettings(user._id);
      await mockStore.createActivity(user._id, 'user_login', 'User registered and logged in via Google OAuth.');
    }

    return done(null, user);
  } catch (error) {
    return done(error, null);
  }
};

const clientID = process.env.GOOGLE_CLIENT_ID?.trim();
const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
export const googleEnabled = [clientID, clientSecret].every(value => value && value !== 'CHANGE_ME');

if (googleEnabled) {
  passport.use(new GoogleStrategy({
    clientID,
    clientSecret,
    callbackURL: '/api/auth/google/callback',
    proxy: true,
  }, verifyGoogleProfile));
}

passport.serializeUser((user, done) => {
  done(null, user.id || user._id);
});

passport.deserializeUser(async (id, done) => {
  try {
    const isDbConnected = mongoose.connection.readyState === 1;
    let user;
    if (isDbConnected && mongoose.Types.ObjectId.isValid(id)) {
      user = await User.findById(id);
    } else {
      user = await mockStore.findUserById(id);
    }
    done(null, user);
  } catch (err) {
    done(err, null);
  }
});

export default passport;
