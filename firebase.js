// FlipChatPlay Firebase Realtime Database & Anonymous Auth helper
import { initializeApp, getApps } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  getAuth,
  signInAnonymously,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
  updateProfile,
  onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  getDatabase,
  goOnline,
  goOffline,
  ref,
  set,
  get,
  update,
  onValue,
  off,
  onDisconnect
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-database.js";

const DEFAULT_FIREBASE_CONFIG = {
  apiKey: "AIzaSyCnkoU0o9ZOZ1DicnFlR2m7Zrgr64dYxQY",
  authDomain: "flipchatplay.firebaseapp.com",
  databaseURL: "https://flipchatplay-default-rtdb.firebaseio.com",
  projectId: "flipchatplay",
  storageBucket: "flipchatplay.firebasestorage.app",
  messagingSenderId: "781982966488",
  appId: "1:781982966488:web:72de694b5e427f148cedad",
  measurementId: "G-QZ7B24R731"
};

function getResolvedFirebaseConfig() {
  const globalOverride =
    typeof window !== "undefined" && window.FCP_FIREBASE_CONFIG && typeof window.FCP_FIREBASE_CONFIG === "object"
      ? window.FCP_FIREBASE_CONFIG
      : {};
  return {
    ...DEFAULT_FIREBASE_CONFIG,
    ...globalOverride,
    databaseURL: "https://flipchatplay-default-rtdb.firebaseio.com"
  };
}

let firebaseApp = null;
let firebaseAuth = null;
let firebaseDb = null;
let activeRoomCode = null;
let activeRoomRef = null;
let activeRoomUnsub = null;
let currentUid = null;
let currentNickname = "";
let currentIsHost = false;
let currentAuthMode = "pending";
let idleDisconnectTimer = null;
const IDLE_OFFLINE_MS = 5 * 60 * 1000;

function ensureFirebaseAppAndAuth() {
  if (!firebaseApp) {
    const config = getResolvedFirebaseConfig();
    const existing = getApps();
    firebaseApp = existing.length > 0 ? existing[0] : initializeApp(config);
    if (config.apiKey) {
      try {
        firebaseAuth = getAuth(firebaseApp);
      } catch (err) {
        console.warn("[FlipChatPlay Firebase] Auth init skipped:", err && err.message ? err.message : err);
        firebaseAuth = null;
      }
    }
  }
  return { app: firebaseApp, auth: firebaseAuth };
}

function ensureFirebaseDb() {
  const { app } = ensureFirebaseAppAndAuth();
  if (!firebaseDb) {
    const config = getResolvedFirebaseConfig();
    firebaseDb = getDatabase(app, config.databaseURL);
  }
  return firebaseDb;
}

function bringDbOnline() {
  const db = ensureFirebaseDb();
  try {
    goOnline(db);
  } catch (e) {}
  return db;
}

function putDbOffline() {
  if (!firebaseDb) return;
  try {
    goOffline(firebaseDb);
  } catch (e) {}
}

function ensureFirebaseInit(options) {
  const { app, auth } = ensureFirebaseAppAndAuth();
  const db = options && options.withDb ? ensureFirebaseDb() : firebaseDb;
  return { app, auth, db };
}

function makeFallbackUid() {
  const key = "fcp_guest_uid";
  try {
    let saved = sessionStorage.getItem(key);
    if (!saved) {
      saved = "guest_" + Math.random().toString(36).slice(2, 10);
      sessionStorage.setItem(key, saved);
    }
    return saved;
  } catch (e) {
    return "guest_" + Math.random().toString(36).slice(2, 10);
  }
}

async function waitForAuthReady(auth) {
  if (!auth) return null;
  if (typeof auth.authStateReady === "function") {
    try {
      await auth.authStateReady();
      return auth.currentUser || null;
    } catch (e) {}
  }
  if (auth.currentUser) return auth.currentUser;
  return new Promise((resolve) => {
    let settled = false;
    const unsub = onAuthStateChanged(
      auth,
      (user) => {
        if (settled) return;
        settled = true;
        try { unsub(); } catch (e) {}
        resolve(user || null);
      },
      () => {
        if (settled) return;
        settled = true;
        try { unsub(); } catch (e) {}
        resolve(auth.currentUser || null);
      }
    );
    setTimeout(() => {
      if (settled) return;
      settled = true;
      try { unsub(); } catch (e) {}
      resolve(auth.currentUser || null);
    }, 2500);
  });
}

async function ensureAuthenticatedUser(nickname) {
  const cleanName = String(nickname || "").trim().slice(0, 24) || "Guest";
  currentNickname = cleanName;
  const { auth } = ensureFirebaseInit();

  if (auth) {
    try {
      let user = await waitForAuthReady(auth);
      if (!user) {
        const cred = await signInAnonymously(auth);
        user = cred && cred.user ? cred.user : auth.currentUser;
      }
      if (!user || !user.uid) {
        throw new Error("Firebase Auth user UID is not ready yet. Please try again.");
      }
      currentUid = user.uid;
      currentAuthMode = user.isAnonymous ? "anonymous" : "google";
      try {
        if (user.isAnonymous && user.displayName !== cleanName) {
          await updateProfile(user, { displayName: cleanName });
        }
      } catch (profileErr) {
        // Non-fatal if profile update is restricted
      }
      return { uid: currentUid, nickname: cleanName, authMode: currentAuthMode };
    } catch (authErr) {
      const code = (authErr && authErr.code) ? authErr.code : "";
      if (code === "auth/operation-not-allowed" || code === "auth/admin-restricted-operation") {
        throw new Error("Guest Anonymous Auth is not enabled in Firebase Console (Authentication -> Sign-in method -> Anonymous).");
      }
      throw new Error("Firebase Auth failed: " + ((authErr && authErr.message) ? authErr.message : code || "unknown error"));
    }
  }

  currentUid = makeFallbackUid();
  currentAuthMode = "guest-fallback";
  return { uid: currentUid, nickname: cleanName, authMode: currentAuthMode };
}

async function signInWithNickname(nickname) {
  return ensureAuthenticatedUser(nickname);
}

async function signInWithGoogle() {
  const { app, auth } = ensureFirebaseInit();
  let authInstance = auth;
  if (!authInstance) {
    const config = getResolvedFirebaseConfig();
    if (!config.apiKey) {
      throw new Error("Google Sign-In requires a Firebase Web API Key in window.FCP_FIREBASE_CONFIG. You can use Continue as Guest right now!");
    }
    authInstance = getAuth(app);
    firebaseAuth = authInstance;
  }
  const provider = new GoogleAuthProvider();
  let cred;
  try {
    cred = await signInWithPopup(authInstance, provider);
  } catch (err) {
    const code = (err && err.code) ? err.code : "";
    if (code === "auth/popup-blocked" || code === "auth/operation-not-supported-in-this-environment") {
      throw new Error("Google Sign-In popup was blocked on this browser/app mode. Allow popups or tap Continue as Guest!");
    }
    if (code === "auth/popup-closed-by-user" || code === "auth/cancelled-popup-request") {
      throw new Error("Google Sign-In was cancelled.");
    }
    throw err;
  }
  const user = cred && cred.user ? cred.user : null;
  if (!user) {
    throw new Error("Google Sign-In did not return a user.");
  }
  const displayName = String(user.displayName || user.email || "Google Player").trim().slice(0, 24);
  currentUid = user.uid;
  currentNickname = displayName;
  currentAuthMode = "google";
  return {
    uid: currentUid,
    nickname: displayName,
    email: user.email || "",
    photoURL: user.photoURL || "",
    authMode: "google"
  };
}

async function signOutFirebaseUser() {
  const { auth } = ensureFirebaseInit();
  if (auth && auth.currentUser) {
    await signOut(auth);
  }
  currentUid = null;
  currentAuthMode = "pending";
}

function randomFourLetterCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  let code = "";
  for (let i = 0; i < 4; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return code;
}

async function generateUniqueRoomCode() {
  const db = ensureFirebaseDb();
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = randomFourLetterCode();
    const snap = await get(ref(db, "rooms/" + candidate));
    if (!snap.exists()) {
      return candidate;
    }
  }
  return randomFourLetterCode();
}

function detachActiveRoomListener() {
  if (typeof activeRoomUnsub === "function") {
    try {
      activeRoomUnsub();
    } catch (e) {}
  }
  if (activeRoomRef) {
    try {
      off(activeRoomRef);
    } catch (e) {}
  }
  activeRoomUnsub = null;
  activeRoomRef = null;
}

function subscribeToRoom(code, onRoomUpdate) {
  const db = ensureFirebaseDb();
  detachActiveRoomListener();
  activeRoomCode = code;
  activeRoomRef = ref(db, "rooms/" + code);
  activeRoomUnsub = onValue(
    activeRoomRef,
    (snapshot) => {
      const val = snapshot.exists() ? snapshot.val() : null;
      if (typeof onRoomUpdate === "function") {
        onRoomUpdate(val, code);
      }
    },
    (error) => {
      console.warn("[FlipChatPlay Firebase] Room listener error:", error && error.message ? error.message : error);
    }
  );
}

async function hostRoom({ nickname, characterIdx = 0, outfitId = "casual", initialState, onRoomUpdate }) {
  const identity = await ensureAuthenticatedUser(nickname);
  if (!identity || !identity.uid) {
    throw new Error("Authentication UID is missing. Cannot host room.");
  }
  const db = bringDbOnline();
  const code = await generateUniqueRoomCode();
  const now = Date.now();
  currentIsHost = true;

  // Start room with ONLY the host; other players appear only when they join with this room's code
  const initialPlayersMap = {
    [identity.uid]: {
      name: identity.nickname,
      points: 0,
      characterIdx: Number(characterIdx) || 0,
      outfitId: String(outfitId || "casual"),
      uid: identity.uid,
      isHost: true,
      joinedAt: now
    }
  };

  const payload = {
    code,
    hostUid: identity.uid,
    hostName: identity.nickname,
    createdAt: now,
    updatedAt: now,
    updatedBy: identity.uid,
    round: (initialState && initialState.round) || 1,
    totalRounds: (initialState && initialState.totalRounds) || 5,
    activeCard: (initialState && initialState.activeCard) || null,
    flipped: Boolean(initialState && initialState.flipped),
    timerEndTime: (initialState && initialState.timerEndTime) || 0,
    timerRunning: Boolean(initialState && initialState.timerRunning),
    timerDuration: (initialState && initialState.timerDuration) || 30,
    players: initialPlayersMap,
    members: {
      [identity.uid]: {
        name: identity.nickname,
        isHost: true,
        joinedAt: now
      }
    }
  };

  await set(ref(db, "rooms/" + code), payload);
  try {
    onDisconnect(ref(db, "rooms/" + code + "/members/" + identity.uid)).remove();
  } catch (e) {}

  subscribeToRoom(code, onRoomUpdate);
  return { code, uid: identity.uid, nickname: identity.nickname, isHost: true, authMode: identity.authMode };
}

async function joinRoom({ code, nickname, characterIdx = 0, outfitId = "casual", onRoomUpdate }) {
  const cleanCode = String(code || "").trim().toUpperCase().replace(/[^A-Z]/g, "").slice(0, 4);
  if (cleanCode.length !== 4) {
    throw new Error("Please enter a valid 4-letter room code.");
  }
  const identity = await ensureAuthenticatedUser(nickname);
  if (!identity || !identity.uid) {
    throw new Error("Authentication UID is missing. Cannot join room.");
  }
  const db = bringDbOnline();
  const roomRef = ref(db, "rooms/" + cleanCode);
  const snap = await get(roomRef);
  if (!snap.exists()) {
    throw new Error("Room " + cleanCode + " was not found.");
  }

  const roomData = snap.val() || {};
  const now = Date.now();
  currentIsHost = roomData.hostUid === identity.uid;

  const existingPlayerEntry =
    roomData.players && !Array.isArray(roomData.players) && roomData.players[identity.uid]
      ? roomData.players[identity.uid]
      : null;

  const joinedPlayerRecord = {
    name: identity.nickname,
    points: existingPlayerEntry ? (Number(existingPlayerEntry.points) || 0) : 0,
    characterIdx: Number(characterIdx) || (existingPlayerEntry ? (Number(existingPlayerEntry.characterIdx) || 0) : 0),
    outfitId: String(outfitId || (existingPlayerEntry && existingPlayerEntry.outfitId) || "casual"),
    uid: identity.uid,
    isHost: currentIsHost,
    joinedAt: now
  };

  // Use update() on players/{uid} (never set() on the room node) so existing room data is preserved
  await update(ref(db, "rooms/" + cleanCode + "/players/" + identity.uid), joinedPlayerRecord);

  if (!roomData.players || typeof roomData.players !== "object" || Array.isArray(roomData.players)) {
    roomData.players = {};
  }
  roomData.players[identity.uid] = joinedPlayerRecord;

  try {
    await update(ref(db, "rooms/" + cleanCode + "/members/" + identity.uid), {
      name: identity.nickname,
      isHost: currentIsHost,
      joinedAt: now
    });
  } catch (e) {}

  try {
    onDisconnect(ref(db, "rooms/" + cleanCode + "/members/" + identity.uid)).remove();
  } catch (e) {}

  subscribeToRoom(cleanCode, onRoomUpdate);
  return {
    code: cleanCode,
    uid: identity.uid,
    nickname: identity.nickname,
    isHost: currentIsHost,
    authMode: identity.authMode,
    roomData
  };
}

async function syncRoomState(partialState) {
  if (!activeRoomCode) return;
  const { auth, db } = ensureFirebaseInit({ withDb: true });
  let uid = currentUid;
  if (auth) {
    const user = await waitForAuthReady(auth);
    if (!user || !user.uid) {
      throw new Error("Auth user is not ready; skipped room update.");
    }
    uid = user.uid;
    currentUid = uid;
    currentAuthMode = user.isAnonymous ? "anonymous" : "google";
  }
  if (!uid) return;
  const patch = {
    ...partialState,
    updatedAt: Date.now(),
    updatedBy: uid
  };
  // Never overwrite the entire rooms/{code}/players map in a patch (only update per-UID child paths)
  // so concurrent player joins are never wiped out; only kickPlayer() removes a player.
  if (!currentIsHost) {
    delete patch.hostUid;
    delete patch.hostName;
    delete patch.activeGameKey;
    delete patch.gameModeEnabled;
    delete patch.kicked;
    if (patch.players && typeof patch.players === "object") {
      const ownEntry = patch.players[uid];
      delete patch.players;
      if (ownEntry) {
        patch["players/" + uid] = ownEntry;
      }
    }
  } else if (patch.players && typeof patch.players === "object") {
    const playersObj = patch.players;
    delete patch.players;
    Object.keys(playersObj).forEach((pUid) => {
      if (pUid && playersObj[pUid] && typeof playersObj[pUid] === "object") {
        patch["players/" + pUid] = playersObj[pUid];
      }
    });
  }
  const cleanPatch = JSON.parse(JSON.stringify(patch));
  await update(ref(db, "rooms/" + activeRoomCode), cleanPatch);
}

async function kickPlayer(targetUid) {
  if (!activeRoomCode) throw new Error("Not connected to an online room.");
  if (!currentIsHost) throw new Error("Only the room host can kick players.");
  const cleanTarget = String(targetUid || "").trim();
  if (!cleanTarget || cleanTarget === currentUid) {
    throw new Error("Cannot kick yourself.");
  }
  const { auth, db } = ensureFirebaseInit({ withDb: true });
  if (auth) {
    const user = await waitForAuthReady(auth);
    if (!user || !user.uid || user.uid !== currentUid) {
      throw new Error("Host authentication is not ready.");
    }
  }
  const snap = await get(ref(db, "rooms/" + activeRoomCode));
  if (!snap.exists()) return;
  const roomData = snap.val() || {};
  if (roomData.hostUid !== currentUid) {
    currentIsHost = false;
    throw new Error("Only the room host can kick players.");
  }
  await update(ref(db, "rooms/" + activeRoomCode), {
    ["players/" + cleanTarget]: null,
    ["members/" + cleanTarget]: null,
    ["kicked/" + cleanTarget]: true,
    updatedAt: Date.now(),
    updatedBy: currentUid
  });
}

async function leaveRoom() {
  if (idleDisconnectTimer) {
    clearTimeout(idleDisconnectTimer);
    idleDisconnectTimer = null;
  }
  const code = activeRoomCode;
  const uid = currentUid;
  const wasHost = currentIsHost;
  detachActiveRoomListener();
  activeRoomCode = null;
  currentIsHost = false;
  if (code && uid && firebaseDb) {
    try {
      const roomRef = ref(firebaseDb, "rooms/" + code);
      const patch = {
        ["members/" + uid]: null,
        ["players/" + uid]: null,
        updatedAt: Date.now(),
        updatedBy: uid
      };
      if (wasHost) {
        const snap = await get(roomRef);
        if (snap.exists()) {
          const roomData = snap.val() || {};
          const rawPlayers = (roomData.players && typeof roomData.players === "object") ? roomData.players : {};
          const remaining = Object.keys(rawPlayers)
            .map((k) => rawPlayers[k])
            .filter((p) => p && p.uid && p.uid !== uid)
            .sort((a, b) => (Number(a.joinedAt) || 0) - (Number(b.joinedAt) || 0));
          if (remaining.length > 0) {
            const nextHost = remaining[0];
            patch.hostUid = nextHost.uid;
            patch.hostName = nextHost.name || "Host";
            patch["players/" + nextHost.uid + "/isHost"] = true;
            patch["members/" + nextHost.uid + "/isHost"] = true;
          }
        }
      }
      await update(roomRef, patch);
    } catch (e) {}
  }
  putDbOffline();
}

async function claimHostIfEligible(roomCode) {
  if (!roomCode || !currentUid || !firebaseDb) return false;
  try {
    const roomRef = ref(firebaseDb, "rooms/" + roomCode);
    const snap = await get(roomRef);
    if (!snap.exists()) return false;
    const roomData = snap.val() || {};
    const members = (roomData.members && typeof roomData.members === "object") ? roomData.members : {};
    if (roomData.hostUid && members[roomData.hostUid]) {
      currentIsHost = (roomData.hostUid === currentUid);
      return currentIsHost;
    }
    const rawPlayers = (roomData.players && typeof roomData.players === "object") ? roomData.players : {};
    const candidates = Object.keys(rawPlayers)
      .map((k) => rawPlayers[k])
      .filter((p) => p && p.uid && members[p.uid])
      .sort((a, b) => (Number(a.joinedAt) || 0) - (Number(b.joinedAt) || 0));
    if (candidates.length > 0 && candidates[0].uid === currentUid) {
      currentIsHost = true;
      await update(roomRef, {
        hostUid: currentUid,
        hostName: candidates[0].name || currentNickname || "Host",
        ["players/" + currentUid + "/isHost"]: true,
        ["members/" + currentUid + "/isHost"]: true,
        updatedAt: Date.now(),
        updatedBy: currentUid
      });
      return true;
    }
  } catch (e) {}
  return false;
}

function setHostStatus(isHostFlag) {
  currentIsHost = Boolean(isHostFlag);
}

function getStatus() {
  return {
    connected: Boolean(activeRoomCode),
    roomCode: activeRoomCode,
    isHost: currentIsHost,
    uid: currentUid,
    nickname: currentNickname,
    authMode: currentAuthMode,
    databaseURL: getResolvedFirebaseConfig().databaseURL
  };
}

if (typeof window !== "undefined") {
  try {
    const { auth } = ensureFirebaseAppAndAuth();
    if (auth) {
      onAuthStateChanged(auth, (user) => {
        if (user) {
          currentUid = user.uid;
          currentAuthMode = user.isAnonymous ? "anonymous" : "google";
          if (user.displayName && !currentNickname) {
            currentNickname = user.displayName;
          }
        }
      });
    }
  } catch (e) {}

  const handlePageDisconnect = () => {
    if (idleDisconnectTimer) {
      clearTimeout(idleDisconnectTimer);
      idleDisconnectTimer = null;
    }
    detachActiveRoomListener();
    putDbOffline();
  };
  window.addEventListener("pagehide", handlePageDisconnect);
  window.addEventListener("beforeunload", handlePageDisconnect);

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        if (idleDisconnectTimer) clearTimeout(idleDisconnectTimer);
        idleDisconnectTimer = setTimeout(() => {
          idleDisconnectTimer = null;
          putDbOffline();
        }, IDLE_OFFLINE_MS);
      } else {
        if (idleDisconnectTimer) {
          clearTimeout(idleDisconnectTimer);
          idleDisconnectTimer = null;
        }
        if (firebaseDb && activeRoomCode) {
          bringDbOnline();
        }
      }
    });
  }

  window.FCPFirebase = {
    init: ensureFirebaseInit,
    signInWithNickname,
    signInWithGoogle,
    signOutFirebaseUser,
    generateUniqueRoomCode,
    hostRoom,
    joinRoom,
    syncRoomState,
    kickPlayer,
    leaveRoom,
    claimHostIfEligible,
    setHostStatus,
    getStatus,
    databaseURL: "https://flipchatplay-default-rtdb.firebaseio.com"
  };
}

export {
  ensureFirebaseInit,
  signInWithNickname,
  signInWithGoogle,
  signOutFirebaseUser,
  generateUniqueRoomCode,
  hostRoom,
  joinRoom,
  syncRoomState,
  kickPlayer,
  leaveRoom,
  claimHostIfEligible,
  setHostStatus,
  getStatus
};
