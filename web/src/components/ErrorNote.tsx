import { needsFreshSignIn } from "../lib/errors";
import { signOutAndGoToSignIn } from "../lib/sign-out";

/**
 * The inline error line used by settings panes. When the server wants a fresh sign-in for a sensitive action,
 * it adds a "Sign in again" button that signs out and opens /sign-in.
 */
export function ErrorNote({ message }: { message: string }) {
  if (!message) return null;
  return (
    <p className="err" role="alert">
      {message}
      {needsFreshSignIn(message) && (
        <>
          {" "}
          <button className="btn quiet" type="button" onClick={() => void signOutAndGoToSignIn()}>
            Sign in again
          </button>
        </>
      )}
    </p>
  );
}
