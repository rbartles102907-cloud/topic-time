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
  ref,
  set,
  get,
  update,
  onValue,
  off,
  onDisconnect
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-database.js";

const DEFAULT_FIREBASE_CONFIG = {
  databaseURL: "https://flipchatplay-default-rtdb.firebaseio.com"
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

function ensureFirebaseInit() {
  if (!firebaseApp) {
    const config = getResolvedFirebaseConfig();
    const existing = getApps();
    firebaseApp = existing.length > 0 ? existing[0] : initializeApp(config);
    firebaseDb = getDatabase(firebaseApp, config.databaseURL);
    if (config.apiKey) {
      try {
        firebaseAuth = getAuth(firebaseApp);
      } catch (err) {
        console.warn("[FlipChatPlay Firebase] Auth init skipped:", err && err.message ? err.message : err);
        firebaseAuth = null;
      }
    }
  }
  return { app: firebaseApp, auth: firebaseAuth, db: firebaseDb };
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

async function signInWithNickname(nickname) {
  const cleanName = String(nickname || "").trim().slice(0, 24) || "Guest";
  currentNickname = cleanName;
  const { auth } = ensureFirebaseInit();

  if (auth) {
    try {
      let user = auth.currentUser;
      if (!user) {
        const cred = await signInAnonymously(auth);
        user = cred && cred.user ? cred.user : null;
      }
      if (user) {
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
      }
    } catch (authErr) {
      console.warn("[FlipChatPlay Firebase] Anonymous Auth unavailable, using guest ID:", authErr && authErr.message ? authErr.message : authErr);
    }
  }

  currentUid = makeFallbackUid();
  currentAuthMode = "guest-fallback";
  return { uid: currentUid, nickname: cleanName, authMode: currentAuthMode };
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
  const cred = await signInWithPopup(authInstance, provider);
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
  const { db } = ensureFirebaseInit();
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
  const { db } = ensureFirebaseInit();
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

async function hostRoom({ nickname, initialState, onRoomUpdate }) {
  const identity = await signInWithNickname(nickname);
  const { db } = ensureFirebaseInit();
  const code = await generateUniqueRoomCode();
  const now = Date.now();
  currentIsHost = true;

  const initialPlayers = Array.isArray(initialState && initialState.players) && initialState.players.length > 0
    ? initialState.players
    : [{ name: identity.nickname, points: 0, uid: identity.uid }];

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
    players: initialPlayers,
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

async function joinRoom({ code, nickname, onRoomUpdate }) {
  const cleanCode = String(code || "").trim().toUpperCase().replace(/[^A-Z]/g, "").slice(0, 4);
  if (cleanCode.length !== 4) {
    throw new Error("Please enter a valid 4-letter room code.");
  }
  const identity = await signInWithNickname(nickname);
  const { db } = ensureFirebaseInit();
  const roomRef = ref(db, "rooms/" + cleanCode);
  const snap = await get(roomRef);
  if (!snap.exists()) {
    throw new Error("Room " + cleanCode + " was not found.");
  }

  const roomData = snap.val() || {};
  const now = Date.now();
  currentIsHost = roomData.hostUid === identity.uid;

  const existingPlayers = Array.isArray(roomData.players) ? roomData.players.slice() : [];
  const alreadyListed = existingPlayers.some(
    (p) => p && String(p.name || "").trim().toLowerCase() === identity.nickname.toLowerCase()
  );
  if (!alreadyListed) {
    existingPlayers.push({ name: identity.nickname, points: 0, uid: identity.uid });
  }

  await update(roomRef, {
    players: existingPlayers,
    updatedAt: now,
    updatedBy: identity.uid,
    ["members/" + identity.uid]: {
      name: identity.nickname,
      isHost: currentIsHost,
      joinedAt: now
    }
  });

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
  const { db } = ensureFirebaseInit();
  const patch = {
    ...partialState,
    updatedAt: Date.now(),
    updatedBy: currentUid || "local"
  };
  await update(ref(db, "rooms/" + activeRoomCode), patch);
}

async function leaveRoom() {
  const code = activeRoomCode;
  const uid = currentUid;
  detachActiveRoomListener();
  activeRoomCode = null;
  currentIsHost = false;
  if (code && uid && firebaseDb) {
    try {
      await set(ref(firebaseDb, "rooms/" + code + "/members/" + uid), null);
    } catch (e) {}
  }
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
    const { auth } = ensureFirebaseInit();
    if (auth) {
      onAuthStateChanged(auth, (user) => {
        if (user) {
          currentUid = user.uid;
          currentAuthMode = "anonymous";
        }
      });
    }
  } catch (e) {}

  window.FCPFirebase = {
    init: ensureFirebaseInit,
    signInWithNickname,
    signInWithGoogle,
    signOutFirebaseUser,
    generateUniqueRoomCode,
    hostRoom,
    joinRoom,
    syncRoomState,
    leaveRoom,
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
  leaveRoom,
  getStatus
};
