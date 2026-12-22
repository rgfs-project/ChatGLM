import { useState, type JSX } from 'react';
import { X } from 'lucide-react';
import { ChangePasswordForm } from './Auth.js';
import { readTheme, saveTheme, type ThemePreference } from './theme.js';
import { toast } from './toasts.js';

const THEMES: Array<[ThemePreference, string]> = [
  ['system', 'System'],
  ['light', 'Light'],
  ['dark', 'Dark'],
];

export function SettingsPanel({
  admin,
  onAdmin,
  onLogout,
  onClose,
}: {
  admin: boolean;
  onAdmin: () => void;
  onLogout: () => void;
  onClose: () => void;
}): JSX.Element {
  const [theme, setTheme] = useState<ThemePreference>(readTheme);
  return (
    <div className="settings">
      <div className="dialog-head">
        <h2>Settings</h2>
        <button className="icon-btn" aria-label="Close" onClick={onClose}>
          <X size={20} aria-hidden="true" />
        </button>
      </div>
      <fieldset className="segmented">
        <legend>Theme</legend>
        <div>
          {THEMES.map(([value, label]) => (
            <label key={value}>
              <input
                type="radio"
                name="theme"
                checked={theme === value}
                onChange={() => {
                  setTheme(value);
                  saveTheme(value);
                }}
              />
              <span>{label}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <ChangePasswordForm onDone={() => toast('Password changed', 'success')} />
      <div className="settings-foot">
        {admin && (
          <button className="link-btn" onClick={onAdmin}>
            Open Admin
          </button>
        )}
        <button className="link-btn push-right" onClick={onLogout}>
          Log Out
        </button>
      </div>
    </div>
  );
}
