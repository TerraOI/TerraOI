"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import styles from "./sign-in.module.css";

type State = "opening" | "incomplete" | "failed";

/** The shape `newInvitationToken` writes (`src/platform/identity/invitation-token.ts`). */
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

/** `JOINED_PATH` in `src/platform/identity/display-name.ts`. */
const NEXT_PATH = "/account?joined=1";

const leaveFor = (path: string) => window.location.replace(path);

/**
 * Opens an invitation link (#558). The token arrives after the `#`. It leaves the address bar and the
 * history entry before anything is sent, goes to the server in a request body, and is never rendered.
 * The account page that follows asks someone who now has access for their name (#878). It sends everyone
 * else to the login page, which shows the sign-in form or the no-access page.
 */
export function OpenInvitation({ go = leaveFor }: { go?: (path: string) => void }) {
  const token = useRef("");
  const [state, setState] = useState<State>("opening");

  const send = useCallback(async () => {
    if (!TOKEN_SHAPE.test(token.current)) {
      setState("incomplete");
      return;
    }
    setState("opening");
    let status = 0;
    try {
      const response = await fetch("/auth/invitation", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: token.current }).toString(),
        // The server redirects only to say it is unavailable. Following that would look like success.
        redirect: "manual",
      });
      status = response.status;
    } catch {
      // Offline or cut off: the same message as any other failure.
    }
    if (status === 204) go(NEXT_PATH);
    else setState(status === 400 ? "incomplete" : "failed");
  }, [go]);

  useEffect(() => {
    const open = async () => {
      const fragment = window.location.hash.slice(1);
      if (fragment.length > 0) token.current = fragment;
      window.history.replaceState(null, "", window.location.pathname);
      await send();
    };
    void open();
    // Pasting the full link over a cut-off one changes only the fragment, which does not reload the page.
    window.addEventListener("hashchange", open);
    return () => window.removeEventListener("hashchange", open);
  }, [send]);

  return (
    <>
      <h1 className={styles.heading}>Your invitation</h1>
      <noscript>
        <p className={styles.body}>Turn on JavaScript in your browser, then open the link in the email again.</p>
      </noscript>
      {state === "opening" ? <p className={styles.body}>Opening your invitation…</p> : null}
      {state === "incomplete" ? (
        <p className={styles.body} role="alert">
          This invitation link is not complete. Open the link in the email again, or ask for a new invitation.
        </p>
      ) : null}
      {state === "failed" ? (
        <>
          <p className={styles.body} role="alert">
            Your invitation could not be opened. Check your connection and try again.
          </p>
          <button type="button" className={styles.primary} onClick={() => void send()}>
            Try again
          </button>
        </>
      ) : null}
    </>
  );
}
