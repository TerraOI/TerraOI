// A component-level props shape, not a src/contracts/ type.
// T-103/T-204 map the validated TenantBrand onto it.
export type SignInBrand = {
  name: string; // "Company1" / "TerraOI"
  tagline: string;
  logoUrl: string; // same-origin path or https URL only; validated by T-103
  primary: string; // #RRGGBB; anything else falls back to a neutral color
  onPrimary: string; // #RRGGBB
  accent: string; // #RRGGBB
  showPoweredBy: boolean; // true only in powered mode
  supportLabel: string;
};

export type SignInMethod = "microsoft" | "magic_link" | "password";

export type SignInStatus =
  | "idle"
  | "link_sent"
  | "invalid_credentials"
  | "rate_limited"
  | "unavailable"
  | "link_invalid";

export type SignInFormAction = (form: FormData) => void | Promise<void>;

export type SignInPageProps = {
  brand: SignInBrand;
  /** The address the user is on, shown as the routing island (#65); kept out of `SignInBrand`. */
  host?: string;
  enabledMethods: readonly SignInMethod[]; // rendered in this order
  status: SignInStatus;
  /**
   * Magic-link submit target. A string posts to a route handler (preferred for T-102: the handler
   * alone has the edge-delivered `request.url`). A function is a React 19 server action (dev
   * preview / T-201 experiments). A string must be a same-origin path ("/auth/..."); anything
   * else, or a string without `csrfToken`, renders no form (#44).
   */
  magicLinkAction?: SignInFormAction | string;
  /** CSRF token closed over by the page; a hidden field in every sign-in form. Required for a string action. */
  csrfToken?: string;
  /** Password submit target from T-201; same string rules as `magicLinkAction`. */
  passwordAction?: SignInFormAction | string;
  /** Reset-link request target (`POST /auth/password-reset`, #590); same string rules. Shows only with the password form. */
  passwordResetAction?: SignInFormAction | string;
  /** Microsoft start target from T-201 (`POST /auth/entra`); same string rules as `magicLinkAction`. */
  microsoftAction?: SignInFormAction | string;
};
