// Shared "projects" (separate boards) helpers for gallery.html,
// viewer.html and add.html.
//
// Model:
//   projects/{id}  { name, createdAt, coverPinId? }
//   pins/{id}      { ...existing fields, projectId }
//
// Pins saved before projects existed have no projectId — they belong to
// the default "Main board" (id MAIN_PROJECT_ID). An admin visit runs
// migrateLegacyPins() once to stamp them, so per-project queries
// (where projectId == X) pick them up. Main can be renamed but never
// deleted, so there's always somewhere for new/orphaned pins to land.

import { db } from './firebase-config.js';
import {
  collection, doc, getDoc, getDocs, setDoc, deleteDoc, query, where, writeBatch, serverTimestamp
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';

export const MAIN_PROJECT_ID = 'main';
export const MAIN_PROJECT_NAME = 'Main board';

// Firestore caps a batch at 500 writes — stay a bit under.
const BATCH_LIMIT = 450;

export function projectRef(id) {
  return doc(db, 'projects', id);
}

export function pinsQueryFor(projectId) {
  return query(collection(db, 'pins'), where('projectId', '==', projectId));
}

export function pinProjectId(data) {
  return (data && data.projectId) || MAIN_PROJECT_ID;
}

export function timestampMillis(ts) {
  if (!ts) return Date.now(); // pending serverTimestamp — treat as "just now"
  if (typeof ts.toMillis === 'function') return ts.toMillis();
  if (typeof ts.seconds === 'number') return ts.seconds * 1000;
  return 0;
}

// Last-opened project, remembered per browser — add.html defaults to it.
export function rememberCurrentProject(id) {
  try { localStorage.setItem('mood-current-project', id); } catch { /* ignore */ }
}
export function lastProject() {
  try { return localStorage.getItem('mood-current-project') || MAIN_PROJECT_ID; }
  catch { return MAIN_PROJECT_ID; }
}

// Admin only. Creates the Main board doc if it doesn't exist yet.
export async function ensureMainProject() {
  const snap = await getDoc(projectRef(MAIN_PROJECT_ID));
  if (!snap.exists()) {
    await setDoc(projectRef(MAIN_PROJECT_ID), { name: MAIN_PROJECT_NAME, createdAt: serverTimestamp() });
  }
}

// Admin only. Stamps projectId: 'main' on every pin that has none.
// Returns how many pins were updated.
export async function migrateLegacyPins() {
  const snap = await getDocs(collection(db, 'pins'));
  const legacy = snap.docs.filter((d) => !d.data().projectId);
  for (let i = 0; i < legacy.length; i += BATCH_LIMIT) {
    const batch = writeBatch(db);
    legacy.slice(i, i + BATCH_LIMIT).forEach((d) => batch.update(d.ref, { projectId: MAIN_PROJECT_ID }));
    await batch.commit();
  }
  return legacy.length;
}

// Admin only. Deletes every pin in a project, chunked under the batch cap.
export async function deleteProjectPins(projectId) {
  const snap = await getDocs(pinsQueryFor(projectId));
  for (let i = 0; i < snap.docs.length; i += BATCH_LIMIT) {
    const batch = writeBatch(db);
    snap.docs.slice(i, i + BATCH_LIMIT).forEach((d) => batch.delete(d.ref));
    await batch.commit();
  }
  return snap.docs.length;
}

// Admin only. Main board is protected — it's the fallback home for pins.
export async function deleteProject(projectId) {
  if (projectId === MAIN_PROJECT_ID) throw new Error('The Main board can\u2019t be deleted.');
  await deleteProjectPins(projectId);
  await deleteDoc(projectRef(projectId));
}

// Admin only. Tells the Android quick-add Worker which project to drop
// shared pins into (the one most recently opened by the admin).
export function setQuickAddTarget(projectId) {
  return setDoc(doc(db, 'config', 'quickAdd'), { projectId, updatedAt: serverTimestamp() })
    .catch(() => { /* best-effort — quick-add falls back to Main */ });
}
