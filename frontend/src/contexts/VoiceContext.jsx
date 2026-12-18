import { checkedFallback, commandBody, reviewText, decideReview, watchExpiry, followUpFor } from '../utils/voiceReview';
import React, { createContext, useContext, useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import api from '../services/api';
import { useAuth } from './AuthContext';
import {
  parseVoiceCommandLocally,
  isVoiceApiUnavailable,
  voiceApiErrorMessage,
} from '../utils/voiceFallback';

const VoiceContext = createContext(undefined);

export const VoiceProvider = ({ children }) => {
  const { settings, isAuthenticated, user, logout } = useAuth();
  const settingsRef = useRef(settings);
  
  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);

  const [voiceState, setVoiceState] = useState('ready'); // ready, listening, thinking, completed
  const [transcript, setTranscript] = useState('');
  const [voiceMessage, setVoiceMessage] = useState('Say "Hey Nova" or click the mic');
  const [pendingAction, setPendingAction] = useState(null);
  
  const recognitionRef = useRef(null);
  const synthRef = useRef(window.speechSynthesis);
  const navigate = useNavigate();

  // Use refs to avoid stale closures in event listeners
  const voiceStateRef = useRef(voiceState);
  const wakeWordListeningRef = useRef(true); // default ON

  useEffect(() => {
    voiceStateRef.current = voiceState;
  }, [voiceState]);

  const handleVoiceCommandRef = useRef(null);
  useEffect(() => {
    handleVoiceCommandRef.current = handleVoiceCommand;
  });

  // Initialize Speech Recognition
  useEffect(() => {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (SpeechRecognition) {
      const rec = new SpeechRecognition();
      rec.continuous = false;
      rec.interimResults = false;
      rec.lang = 'en-US';

      rec.onstart = () => {
        const phrase = settingsRef.current?.voiceWakePhrase || 'Hey Nova';
        if (voiceStateRef.current === 'ready') {
          const msg = phrase.toLowerCase() === 'hey nova'
            ? 'Nova is listening. Say "Hey Nova"'
            : `Nova is listening. Say "${phrase}" or "Hey Nova"`;
          setVoiceMessage(msg);
        } else {
          setVoiceMessage('Listening...');
        }
      };

      rec.onresult = async (event) => {
        const text = event.results[0][0].transcript;
        const lowerText = text.toLowerCase().trim();

        if (voiceStateRef.current === 'ready') {
          const configWakePhrase = (settingsRef.current?.voiceWakePhrase || 'Hey Nova').toLowerCase();
          // 1. Wake word detection state
          if (
            lowerText.includes(configWakePhrase) ||
            lowerText.includes('nova') || 
            lowerText.includes('hey nova') ||
            lowerText.includes('active nova')
          ) {
            setVoiceState('listening');
            setVoiceMessage('Active: Listening for your command...');
            speak('How can I help you?');
            
            // Wait for Nova to finish speaking the prompt, then start listening for the command
            setTimeout(() => {
              try {
                if (recognitionRef.current) {
                  recognitionRef.current.start();
                }
              } catch (e) {
                console.warn('Recognition already active');
              }
            }, 1400);
          }
        } else if (voiceStateRef.current === 'listening') {
          // 2. Active command capture state
          setTranscript(text);
          setVoiceState('thinking');
          setVoiceMessage(`Processing: "${text}"`);
          
          setTimeout(() => {
            if (handleVoiceCommandRef.current) {
              handleVoiceCommandRef.current(text);
            }
          }, 1000);
        }
      };

      rec.onerror = (event) => {
        console.warn('Speech recognition event warning:', event.error);
        
        if (event.error === 'not-allowed') {
          toast.error('Microphone access denied. Enable permissions in your browser URL bar.');
          setVoiceMessage('Microphone permission blocked.');
          wakeWordListeningRef.current = false; // Disable to prevent error loop
        } else if (event.error === 'network') {
          toast.error('Network error. Chrome/Edge speech recognition requires an internet connection.');
          setVoiceMessage('Network connection error.');
          wakeWordListeningRef.current = false;
        } else if (event.error === 'no-speech') {
          // Silent reset
          setVoiceState('ready');
          setVoiceMessage('Nova is listening. Say "Hey Nova"');
        } else if (event.error === 'aborted') {
          // Silent reset
          setVoiceState('ready');
        } else {
          setVoiceState('ready');
          setVoiceMessage('Microphone error. Click to retry.');
        }
      };

      rec.onend = () => {
        const isVoiceEnabled = settingsRef.current?.voiceEnabled ?? true;
        // If wake-word listening is enabled and state is ready, restart the background listener automatically
        if (wakeWordListeningRef.current && voiceStateRef.current === 'ready' && isVoiceEnabled) {
          setTimeout(() => {
            try {
              if (recognitionRef.current && voiceStateRef.current === 'ready' && settingsRef.current?.voiceEnabled !== false) {
                recognitionRef.current.start();
              }
            } catch (e) {
              // Already listening
            }
          }, 400); // Small pause to prevent overlapping
        }
      };

      recognitionRef.current = rec;

      // Start background wake word listener on mount
      setTimeout(() => {
        try {
          const isVoiceEnabled = settingsRef.current?.voiceEnabled ?? true;
          if (recognitionRef.current && voiceStateRef.current === 'ready' && isVoiceEnabled) {
            recognitionRef.current.start();
          }
        } catch (e) {}
      }, 1500);

    } else {
      console.warn('Speech recognition not supported in this browser.');
    }
  }, []);

  // Proactively restart or stop background listener whenever voiceState or settings change
  useEffect(() => {
    const isVoiceEnabled = settings?.voiceEnabled ?? true;
    
    if (!isVoiceEnabled) {
      if (voiceState === 'ready' && recognitionRef.current) {
        try {
          recognitionRef.current.stop();
        } catch (e) {}
        setVoiceMessage('Nova is ready. Click the mic to speak.');
      }
      return;
    }

    if (voiceState === 'ready' && recognitionRef.current && wakeWordListeningRef.current) {
      // Small timeout to allow browser speech synthesis to finish before opening microphone
      const timer = setTimeout(() => {
        try {
          if (voiceStateRef.current === 'ready') {
            recognitionRef.current.start();
            const phrase = settings?.voiceWakePhrase || 'Hey Nova';
            const msg = phrase.toLowerCase() === 'hey nova'
              ? 'Nova is listening. Say "Hey Nova"'
              : `Nova is listening. Say "${phrase}" or "Hey Nova"`;
            setVoiceMessage(msg);
          }
        } catch (e) {
          // Already running
        }
      }, 600);
      return () => clearTimeout(timer);
    }
  }, [voiceState, settings]);

  const speak = (text) => {
    if (!synthRef.current) return;
    synthRef.current.cancel(); // Stop any current speaking
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.rate = settings?.voiceSpeed || 1.0;
    utterance.pitch = settings?.voicePitch || 1.0;
    synthRef.current.speak(utterance);
  };

  const startListening = () => {
    if (recognitionRef.current) {
      try {
        setVoiceState('listening');
        recognitionRef.current.stop(); // stop background wake word listener
        setTimeout(() => {
          try {
            recognitionRef.current.start(); // start active command capture
          } catch(e) {}
        }, 300);
      } catch (e) {
        console.warn('Recognition toggle error');
      }
    } else {
      toast.error('Voice Recognition is not supported in this browser.');
    }
  };

  const stopListening = () => {
    if (recognitionRef.current) {
      recognitionRef.current.stop();
      setVoiceState('ready');
    }
  };

  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const account = user?._id ?? user?.id;
  const activeAccount = useRef(account);
  useEffect(() => {
    activeAccount.current = account;
    setPendingAction(null);
    setVoiceState('ready');
  }, [account, isAuthenticated]);

  useEffect(() => watchExpiry(pendingAction, busy, () => {
    setPendingAction(null);
    setVoiceState('ready');
    toast.error('Proposal expired. Please repeat your command.');
  }), [pendingAction, busy]);

  const decideAction = (confirm) => decideReview(confirm, {
    api, pendingAction, lock, isAuthenticated, logout, toast,
    setBusy, setVoiceMessage, setPendingAction, setVoiceState,
    refresh: () => window.dispatchEvent(new CustomEvent('task_created_via_voice')),
  });

  const handleVoiceCommand = async (command) => {
    const text = command.trim();
    if (!text || pendingAction?.pendingId || lock.current) return;
    lock.current = true;
    const body = commandBody(text, pendingAction);
    setPendingAction(null);
    setVoiceState('thinking');
    setVoiceMessage(`Analyzing: "${text}"`);

    try {
      // Forward text to the backend API to handle NLP intent classification (Gemini or semantic fallback)
      let parsedResult;
      if (!isAuthenticated) {
        // ISP-03 3.6: before sign-in the browser parser only opens the login or registration page
        parsedResult = checkedFallback(parseVoiceCommandLocally(text), false);
      } else {
        try {
          const res = await api.post('/voice/process', body);
          if (activeAccount.current !== account) return;
          parsedResult = res.data;
        } catch (error) {
          if (!isVoiceApiUnavailable(error)) {
            // HTTP 400, 401 or 429: show the server's decision, never fall back
            const msg = voiceApiErrorMessage(error);
            speak(msg);
            setVoiceMessage(msg);
            toast.error(msg);
            setVoiceState('ready');
            return;
          }
          console.warn('Voice backend unavailable, using local navigation commands only.');
          // Only page navigation runs locally
          parsedResult = checkedFallback(parseVoiceCommandLocally(text), true);
        }
      }

      const { action, parameters, response } = parsedResult;

      if (action === 'confirmAction') {
        const summary = reviewText(parsedResult);
        setPendingAction({ ...parsedResult, summary });
        setVoiceState('review');
        setVoiceMessage(response);
        speak(response);
        return;
      }

      const followUp = followUpFor(parsedResult);
      if (followUp) setPendingAction(followUp);

      // Speak back the response
      speak(response);
      setVoiceMessage(response);

      const isQuestion = followUp || response.trim().endsWith('?');
      if (isQuestion) {
        setVoiceState('listening');
        setTimeout(() => {
          try {
            if (recognitionRef.current) {
              recognitionRef.current.stop();
              setTimeout(() => {
                try {
                  recognitionRef.current.start();
                } catch (e) {}
              }, 400);
            }
          } catch (e) {}
        }, 1200);
      } else {
        setVoiceState('completed');
      }

      // Execute structured layout actions returned by the AI agent
      if (action === 'navigatePage') {
        const page = parameters.page;
        setTimeout(() => {
          if (page === 'dashboard') {
            navigate('/dashboard');
          } else if (page === 'login') {
            navigate('/login');
          } else if (page === 'register') {
            navigate('/register');
          } else {
            navigate(`/dashboard/${page}`);
          }
          setVoiceState('ready');
        }, 1500);
      } else if (action === 'loginOAuth') {
        const provider = parameters.provider;
        setTimeout(() => {
          window.dispatchEvent(new Event(`voice_oauth_${provider}`));
          setVoiceState('ready');
        }, 1200);
      } else if (action === 'loginEmail') {
        setTimeout(() => {
          window.dispatchEvent(new Event('voice_login_email'));
          setVoiceState('ready');
        }, 1200);
      } else if (action === 'openTaskModal') {
        navigate('/dashboard/tasks?create=true');
        setTimeout(() => {
          setVoiceState('ready');
        }, 1000);
      } else {
        // Unmatched conversational message
        const isQuestion = response.trim().endsWith('?');
        if (!isQuestion) {
          setTimeout(() => {
            setVoiceState('ready');
          }, 3000);
        }
      }

    } catch (error) {
      console.error('Voice processing action error:', error?.message);
      speak('Failed to process command.');
      setVoiceMessage('Error processing voice query.');
      setVoiceState('ready');
    } finally {
      lock.current = false;
    }
  };

  useEffect(() => {
    window.__handleVoiceCommandForTesting = handleVoiceCommand;
    return () => {
      delete window.__handleVoiceCommandForTesting;
    };
  }, [handleVoiceCommand]);

  return (
    <VoiceContext.Provider
      value={{
        voiceState,
        transcript,
        voiceMessage,
        pendingAction, busy, decideAction,
        handleVoiceCommand,
        startListening,
        stopListening,
        speak,
      }}
    >
      {children}
    </VoiceContext.Provider>
  );
};

export const useVoice = () => {
  const context = useContext(VoiceContext);
  if (!context) {
    throw new Error('useVoice must be used within a VoiceProvider');
  }
  return context;
};
export default VoiceProvider;
