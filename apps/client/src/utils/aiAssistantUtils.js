import { jwtDecode } from "jwt-decode";

export const MAX_INPUT_LENGTH = 500;

export const SAFE_ROUTE_PATTERNS = [
  /^\/$/,
  /^\/home$/,
  /^\/login$/,
  /^\/register$/,
  /^\/cart$/,
  /^\/orders$/,
  /^\/order\/[\w-]+$/,
  /^\/order-summary\/[\w-]+$/,
  /^\/order-list$/,
  /^\/menu-details\/[\w-]+$/,
  /^\/restaurant\/[\w-]+\/menu$/,
  /^\/my-menu$/,
  /^\/my-menu\/[\w-]+\/details$/,
  /^\/manage-restaurant$/,
  /^\/update-menu$/,
  /^\/restaurant-dashboard$/,
  /^\/chat$/,
  /^\/chat\/[\w-]+$/,
  /^\/profile$/,
  /^\/become-seller$/,
  /^\/thanks$/,
  /^\/pay-now\/[\w-]+$/,
  /^\/about$/,
];

export const resolveTargetRoute = (route) => {
  if (!route) {
    return null;
  }

  const normalized = route.trim();
  return SAFE_ROUTE_PATTERNS.some((pattern) => pattern.test(normalized))
    ? normalized
    : null;
};

export const resolveClientAuth = (authState = {}) => {
  const token = authState?.token || localStorage.getItem("token") || null;
  let role = authState?.user?.role || null;

  if (!role && token) {
    try {
      const decoded = jwtDecode(token);
      const isExpired =
        typeof decoded?.exp === "number" && decoded.exp * 1000 <= Date.now();
      if (!isExpired && decoded?.role) {
        role = decoded.role;
      }
    } catch {
      // Ignore malformed tokens so guests can still chat.
    }
  }

  return { token, role };
};

export const buildRoleContext = (role) => {
  if (role === "seller") {
    return "User role: seller. Can ask about their own order counts, active/completed orders, and their own menu items/categories/availability, and use seller-facing routes such as /order-list, /my-menu, /my-menu/:id/details, /manage-restaurant, /restaurant-dashboard, /chat.";
  }
  if (role === "user" || role === "customer") {
    return "User role: buyer. Can browse restaurants and menus and use buyer routes such as /home, /restaurant/:id/menu, /orders, /order-summary/:id, /cart, /menu-details/:id, /chat.";
  }
  return "User role: guest (not logged in). Can ask about restaurants and dishes, and should be guided to /login to browse full menus or order.";
};

export const buildAiRequestHeaders = (token, extraHeaders = {}) => {
  const headers = {
    "Content-Type": "application/json",
    ...extraHeaders,
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
};

export const parseAssistantReply = (text) => {
  if (!text) {
    return { cleanedText: "", target: null };
  }

  const match = text.match(/GOTO:\s*(\S+)/);
  const cleanedText = match
    ? text.replace(/GOTO:\s*\S+/g, "").trim()
    : text.trim();

  const target = match ? resolveTargetRoute(match[1]) : null;

  return { cleanedText, target };
};
