import type { PasswordLoginResult, SignInMethods } from "../../core/auth";

/** What the sign-in screen (`SignIn.svelte`) offers and does; `main` wires it to the relay. */
export interface SignInProps {
  /** Which sign-ins the relay offers now (`GET /auth/methods`). */
  methods: SignInMethods;
  /** This browser can use passkeys here: an HTTPS page with WebAuthn. */
  passkeyAvailable: boolean;
  /**
   * Whether "Keep me signed in on this device" starts checked: this device's
   * choice from Settings or its last sign-in. On when left out.
   */
  keepSignedIn?: boolean;
  /**
   * The status line's first text, such as why the last sign-in ended. Said
   * once the screen is up, so assistive technology reads it.
   */
  notice?: string;
  /** Sign in with the password; on success `main` has already moved on. */
  onPasswordLogin: (
    password: string,
    remember: boolean,
  ) => Promise<PasswordLoginResult>;
  /**
   * Sign in with a passkey: `true` once signed in (`main` has moved on),
   * `false` when the passkey or the relay refused; the screen says so.
   */
  onPasskeyLogin: (remember: boolean) => Promise<boolean>;
}

/** What a refused password sign-in means, said on the sign-in screen. */
export function passwordRefusalText(
  result: Exclude<PasswordLoginResult, { ok: true }>,
): string {
  switch (result.reason) {
    case "wrong-password":
      return "Wrong password. Try again.";
    case "disabled":
      return "Password sign-in is off on this server. Use a passkey.";
    case "throttled":
      return `Too many attempts. Try again in ${result.retryAfterSec} s.`;
  }
}
