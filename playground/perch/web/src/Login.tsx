// Signing in to Perch: not built yet, so the account button and Settings' "Log in" say so.
import { LogIn } from "lucide-react";
import { createPortal } from "react-dom";

/** Signing in to Perch: not built yet, so it says so. */
export const Login = ({ onClose }: { readonly onClose: () => void }) =>
  createPortal(
    <div
      className="scrim"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="sheet login-sheet" role="dialog" aria-label="Log in">
        <div className="login-body">
          <span className="login-mark">
            <LogIn size={20} />
          </span>
          <h2>Perch accounts are coming</h2>
          <p>
            Signing in will sync your projects, threads and settings between Macs. For now
            everything stays on this one.
          </p>
          <button type="button" className="button" autoFocus onClick={onClose}>
            Got it
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
