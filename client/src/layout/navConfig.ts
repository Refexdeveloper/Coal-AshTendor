/** The side menu most logins see, including Portals. */
const CEO_MENU = ["/", "/worklist", "/register", "/bonds", "/guarantees", "/reports/users", "/reports", "/notifications", "/portals"];
/** EMD / ISB / BG register menus — hidden from Sales Team. */
const BOND_MENU = ["/bonds", "/guarantees"];
/** Sales Team: tender work only — no EMD board, ISB bonds, or bank guarantees. */
const SALES_MENU = CEO_MENU.filter((href) => !BOND_MENU.includes(href));
/** Extra menus only the administrator login sees. */
const ADMIN_MENU = ["/email-logs", "/whatsapp-logs", "/admin"];

export const NAV: { href: string; label: string; icon: string }[] = [
  { href: "/", label: "Pipeline", icon: "grid" },
  { href: "/worklist", label: "My worklist", icon: "check" },
  { href: "/register", label: "Tender register", icon: "list" },
  { href: "/bonds", label: "ISB bonds", icon: "shield" },
  { href: "/guarantees", label: "Bank guarantees", icon: "bank" },
  { href: "/reports/users", label: "User report", icon: "users" },
  { href: "/reports", label: "Reports", icon: "chart" },
  { href: "/notifications", label: "Notifications", icon: "bell" },
  { href: "/portals", label: "Portals", icon: "globe" },
  { href: "/email-logs", label: "Email log", icon: "mail" },
  { href: "/whatsapp-logs", label: "WhatsApp log", icon: "chat" },
  { href: "/admin", label: "Administration", icon: "gear" },
];

export function navFor(role: string) {
  const base = role === "SALES" ? SALES_MENU : CEO_MENU;
  return NAV.filter((item) => base.includes(item.href) || (role === "ADMIN" && ADMIN_MENU.includes(item.href)));
}

/** Sales Team must not open EMD, ISB or BG registers. */
export function canSeeBondBoards(role: string) {
  return role !== "SALES";
}

export function navTitle(pathname: string) {
  if (pathname.startsWith("/tenders/") && pathname !== "/tenders/new") return "Tender record";
  if (pathname.startsWith("/guarantees/")) return "Bank guarantee";
  if (pathname.startsWith("/bonds/")) return "Surety bond";
  const match = NAV.find((item) => (item.href === "/" ? pathname === "/" : pathname.startsWith(item.href)));
  return match?.label ?? "Coal & Ash";
}
