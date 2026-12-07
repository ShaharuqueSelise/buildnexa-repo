import { ClipboardCheck, Eye, EyeOff, FileStack, Layers, MessagesSquare } from "lucide-react";
import { useState } from "react";
import type { ReactNode } from "react";
import { useT } from "../../lib/i18n/LocalizationProvider";
import { BrandMark, BrandWord } from "../../shared/m/Brand";
import { Sk } from "../../shared/m/Skeleton";

// Shared frame of the signed-out screens (sign in, activate invitation, reset password):
// Buildnexa brand panel on the left (hidden on phones), the form on the right.
// `hero="ready"` is the panel's variant for the "account is ready" screen: a welcome and the three
// onboarding steps, the first two done.
export function AuthLayout({ children, hero = "default" }: { children: ReactNode; hero?: "default" | "ready" }) {
  const { t } = useT();
  return (
    <div className="login-screen">
      <section className="login-hero" aria-hidden="true">
        <div className="login-hero-brand">
          <BrandMark size={34} className="login-logo" />
          <BrandWord />
        </div>
        {hero === "ready" ? (
          <div className="login-hero-copy">
            <h1>{t("auth.heroReadyTitle")}</h1>
            <p>{t("auth.heroReadyText")}</p>
            <ol className="login-hero-steps">
              <li className="done"><span>1</span>{t("auth.heroStep1")}</li>
              <li className="done"><span>2</span>{t("auth.heroStep2")}</li>
              <li className="now"><span>3</span>{t("auth.heroStep3")}</li>
            </ol>
          </div>
        ) : (
          <div className="login-hero-copy">
            <h1>{t("app.tagline")}</h1>
            <p>{t("auth.heroText")}</p>
            <ul>
              <li><Layers size={18} /> {t("auth.heroDrawings")}</li>
              <li><MessagesSquare size={18} /> {t("auth.heroRfis")}</li>
              <li><ClipboardCheck size={18} /> {t("auth.heroPunch")}</li>
              <li><FileStack size={18} /> {t("auth.heroDocs")}</li>
            </ul>
          </div>
        )}
        <p className="login-hero-foot">© {new Date().getFullYear()} {t("app.name")}</p>
      </section>

      <main className="login-panel">
        <div className="login-form-wrap">
          <div className="login-mobile-brand">
            <BrandMark size={28} className="login-logo" />
            <BrandWord />
          </div>
          {children}
        </div>
      </main>
    </div>
  );
}

// The sign-in screen in grey while we check whether someone is already signed in: the real frame
// (brand panel, tagline, mobile brand) with the form's shapes (title, two fields, button, invite
// note) as grey blocks, so the page does not jump when the form arrives.
export function AuthSkeleton() {
  const { t } = useT();
  return (
    <AuthLayout>
      <div className="login-form" role="status" aria-busy="true">
        <span className="m-sr">{t("shell.loading")}</span>
        <div aria-hidden="true" style={{ display: "grid", gap: 8 }}>
          <Sk w={230} h={26} r={6} />
          <Sk w="88%" h={14} />
        </div>
        <div aria-hidden="true" className="login-field">
          <Sk w={56} h={14} />
          <Sk w="100%" h={48} r={8} />
        </div>
        <div aria-hidden="true" className="login-field">
          <div className="login-field-row"><Sk w={72} h={14} /><Sk w={120} h={13} /></div>
          <Sk w="100%" h={48} r={8} />
        </div>
        <Sk w="100%" h={50} r={8} />
        <Sk w="100%" h={76} r={12} />
      </div>
    </AuthLayout>
  );
}

// Password input with a show/hide toggle; `icon` puts a leading icon inside the field.
export function PasswordInput({
  autoComplete,
  autoFocus,
  icon,
  onChange,
  placeholder,
  value
}: {
  autoComplete: "current-password" | "new-password";
  autoFocus?: boolean;
  icon?: ReactNode;
  onChange: (value: string) => void;
  placeholder?: string;
  value: string;
}) {
  const { t } = useT();
  const [visible, setVisible] = useState(false);
  return (
    <span className={icon ? "login-password login-with-icon" : "login-password"}>
      {icon ? <span className="login-input-icon">{icon}</span> : null}
      <input autoComplete={autoComplete} autoFocus={autoFocus} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} type={visible ? "text" : "password"} value={value} />
      <button
        aria-label={visible ? t("auth.hidePassword") : t("auth.showPassword")}
        className="login-eye"
        onClick={() => setVisible((v) => !v)}
        type="button"
      >
        {visible ? <EyeOff size={18} /> : <Eye size={18} />}
      </button>
    </span>
  );
}

// The code from an emailed link (?code=...), as IAM's own pages read it.
export function codeFromUrl(): string {
  return new URLSearchParams(window.location.search).get("code")?.trim() ?? "";
}

// IAM password policy on dev: 8-64 characters, no character-class rules
// (blocks auth config). IAM checks it again on submit and its message is shown.
export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 64;
