// The first screen after a device's first sign-in with a password (Can #35625): one card offers a passkey on it, looking
// as the offer of notifications that comes after it (pushoffer.ts). Not now ends the offer for good on this device.
import { api, PASSKEY_OFFER_KEY } from "./api";
import { confirmed } from "./confirm";
import { addPasskey, passkeyHint, passkeysHere, type PasskeySite } from "./passkey";
import { button, card, show } from "./pushoffer";

/** Shows the offer when the sign-in page asked for it (auth.ts); resolves once it is answered, or not shown. */
export async function offerPasskey(): Promise<void> {
  if (localStorage.getItem(PASSKEY_OFFER_KEY) !== "ask") return;
  if (!passkeysHere(await api<PasskeySite>("/api/auth/state"))) return;
  const { box, what, actions } = card(
    "Add a passkey on this device?",
    "Then you sign in here with your fingerprint, your face or the device's PIN, without your password. You can add one " +
      "later: your name at the top right."
  );
  return new Promise((resolve) => {
    const end = (): void => {
      localStorage.setItem(PASSKEY_OFFER_KEY, "done");
      resolve();
    };
    const add = button("Add a passkey", true, () => {
      add.disabled = true;
      confirmed(async () => {
        await addPasskey();
        return true;
      }).then(
        (done) => {
          add.disabled = false;
          if (!done) return;
          what.textContent = "This device has a passkey for you now.";
          actions.replaceChildren();
          setTimeout(() => box.remove(), 4000);
          end();
        },
        (err: Error) => {
          add.disabled = false;
          what.textContent = `${passkeyHint(err)} You can try again, or add one later: your name at the top right.`;
        }
      );
    });
    const later = button("Not now", false, () => {
      box.remove();
      end();
    });
    actions.append(add, later);
    show(box);
  });
}
