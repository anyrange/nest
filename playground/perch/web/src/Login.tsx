// Signing in to Perch: not built yet, so the account button and Settings' "Log in" say so.
import { LogIn } from "lucide-react";

import { Dialog } from "./ui.tsx";

export const Login = ({ onClose }: { readonly onClose: () => void }) => (
  <Dialog className="sheet login-sheet" label="Log in" onClose={onClose}>
    <div className="login-body">
      <span className="login-mark">
        <LogIn size={20} />
      </span>
      <h2>Perch accounts are coming</h2>
      <p>
        Signing in will sync your projects, threads and settings between Macs. For now everything
        stays on this one.
      </p>
      <button type="button" className="button" autoFocus onClick={onClose}>
        Got it
      </button>
    </div>
  </Dialog>
);
