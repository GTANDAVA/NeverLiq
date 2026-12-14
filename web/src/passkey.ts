// What the browser is asked for when a passkey is created or used.
//
// Two rules, learnt on a real Windows PC:
// - say where each passkey lives ("transports"): without it, Windows may open a "use your phone" window
//   for a key that is on the PC;
// - prefer this device (Windows Hello, Touch ID) when one is created.
import {
  startAuthentication,
  startRegistration,
  type AuthenticatorTransportFuture,
  type RegistrationResponseJSON,
} from "@simplewebauthn/browser";
import type { PasskeyKitConfig } from "passkey-kit";

type Known = Record<string, { transports: AuthenticatorTransportFuture[]; maker: string }>;

const STORE = "neverliq:passkeys";
/** Microsoft Password Manager. On some PCs it saves a passkey, then fails to sign with it. */
const MICROSOFT_PASSWORD_MANAGER = "d345266801fd4c12926c83a4204853aa";

const known = (): Known => {
  try {
    return JSON.parse(localStorage.getItem(STORE) ?? "{}");
  } catch {
    return {};
  }
};

/** Which product saved the key: bytes 37 to 53 of the authenticator data. */
function maker(r: RegistrationResponseJSON): string {
  const b64 = r.response.authenticatorData;
  if (!b64) return "";
  const bytes = atob(b64.replace(/-/g, "+").replace(/_/g, "/"));
  return [...bytes.slice(37, 53)].map((c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");
}

export const isKnown = (id: string) => !!known()[id];
const isHere = (id: string) => {
  const t = known()[id]?.transports;
  return !!t && t.length === 1 && t[0] === "internal";
};
export const savedByMicrosoft = (id: string) => known()[id]?.maker === MICROSOFT_PASSWORD_MANAGER;

/** The last key created, to explain a failure that comes right after. */
export let lastCreated = "";

export const webAuthn: NonNullable<PasskeyKitConfig["WebAuthn"]> = {
  async startRegistration({ optionsJSON }) {
    lastCreated = "";
    const here = optionsJSON.authenticatorSelection?.authenticatorAttachment === "platform";
    const r = await startRegistration({ optionsJSON: { ...optionsJSON, ...(here ? { hints: ["client-device"] } : {}) } });
    // On this device: say so, and only so. Otherwise repeat what the browser answered (phone, security key).
    const transports: AuthenticatorTransportFuture[] =
      r.authenticatorAttachment === "platform" ? ["internal"] : (r.response.transports ?? []);
    localStorage.setItem(STORE, JSON.stringify({ ...known(), [r.id]: { transports, maker: maker(r) } }));
    lastCreated = r.id;
    return r;
  },
  async startAuthentication({ optionsJSON }) {
    const all = known();
    const allowCredentials = optionsJSON.allowCredentials?.map((c) => {
      const transports = all[c.id]?.transports;
      return transports?.length ? { ...c, transports } : c;
    });
    const here = allowCredentials?.length === 1 && isHere(allowCredentials[0].id);
    return startAuthentication({
      optionsJSON: { ...optionsJSON, ...(allowCredentials ? { allowCredentials } : {}), ...(here ? { hints: ["client-device"] } : {}) },
    });
  },
};
