// Shared Firebase setup for both add.html and viewer.html.
//
// SETUP: paste your project's config below. You get this from the
// Firebase console after creating a project → the gear icon/Project
// settings → scroll to "Your apps" → add a Web app → it shows you an
// object exactly like the one below.
//
// None of these values are secret — a Firebase web config is meant to be
// public (it ships inside every page that uses it). What actually
// protects your data is the Firestore security rules you set in the
// console, not hiding this object. See README.md for the exact rule text
// to paste in Firestore → Rules.

import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js';
import { getAuth, signInAnonymously } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js';
import { getFirestore } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';

const firebaseConfig = {
  apiKey: 'AIzaSyB4_YPHUGncxVbsDdj9i-lymXsw0OGeRpA',
  authDomain: 'cloud-moodboardtest.firebaseapp.com',
  projectId: 'cloud-moodboardtest',
  storageBucket: 'cloud-moodboardtest.firebasestorage.app',
  messagingSenderId: '960277170004',
  appId: '1:960277170004:web:2d37a4cb80095898ce2ac1'
};

export const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db = getFirestore(app);

// Both pages `await ready` before touching Firestore, so every read/write
// happens only once we're signed in. This is anonymous sign-in — no login
// screen, no password, no email. It just quietly tags this browser as "a"
// recognized user so the Firestore rule (request.auth != null) lets it
// through, instead of leaving the whole database wide open to anyone on
// the internet who finds the URL.
export const ready = signInAnonymously(auth);
