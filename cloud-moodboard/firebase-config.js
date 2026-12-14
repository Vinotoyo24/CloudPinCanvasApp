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
import { getAuth, onAuthStateChanged, signInAnonymously } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js';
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
// happens only once we're signed in. Ordinary visitors get anonymous
// sign-in — no login screen, no password, no email. It just quietly tags
// this browser as "a" recognized user so the Firestore rule
// (request.auth != null) lets it through, instead of leaving the whole
// database wide open to anyone on the internet who finds the URL.
//
// Admin sign-in (viewer.html's "Admin sign in" form, email/password) is
// the one exception: if this browser already has a signed-in admin
// session persisted from a previous visit, we must NOT paper over it
// with a fresh anonymous sign-in — that would silently demote an admin
// back to an ordinary anonymous visitor on every reload. So `ready` first
// waits for Firebase to restore whatever session (if any) is already
// persisted in this browser, and only falls back to signing in
// anonymously if there's truly no one signed in yet.
export const ready = new Promise((resolve) => {
  const unsubscribe = onAuthStateChanged(auth, (user) => {
    unsubscribe();
    if (user) {
      resolve(user);
    } else {
      signInAnonymously(auth).then((cred) => resolve(cred.user));
    }
  });
});
