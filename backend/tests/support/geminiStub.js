// Test support for r3AiQuota.test.js: loaded with --import into a NovaTask server process.
// Calls to Gemini get a fixed reply and are recorded in MongoDB, so a test can count the calls
// made by several server processes.
import mongoose from 'mongoose';

const GEMINI_HOST = 'https://generativelanguage.googleapis.com/';
const realFetch = globalThis.fetch;

globalThis.fetch = async (url, options = {}) => {
  if (String(url).startsWith(GEMINI_HOST)) {
    await mongoose.connection.collection('geministubcalls').insertOne({ at: new Date(), pid: process.pid });
    return Response.json({
      candidates: [{ content: { parts: [{ functionCall: { name: 'navigatePage', args: { page: 'tasks' } } }] } }],
    });
  }
  return realFetch(url, options);
};
