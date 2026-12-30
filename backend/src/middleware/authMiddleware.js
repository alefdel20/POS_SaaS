const jwt = require("jsonwebtoken");
const { jwtSecret } = require("../config/env");
const ApiError = require("../utils/ApiError");
const userService = require("../services/userService");
const { normalizeRole } = require("../utils/roles");
const { requireActorBusinessId } = require("../utils/tenant");
const { controlsStock, isClinicalPos, CLINICAL_POS_TYPES } = require("../utils/business");
const { assertBusinessAccessAllowed } = require("../services/businessSubscriptionService");

async function requireAuth(req, res, next) {
  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }

  const authHeader = req.headers.authorization || req.headers.Authorization;

  if (!authHeader) {
    return next(new ApiError(401, "Autenticación requerida"));
  }

  const [scheme, token] = String(authHeader).trim().split(/\s+/);

  if (!scheme || !token || scheme.toLowerCase() !== "bearer") {
    return next(new ApiError(401, "Autenticación requerida"));
  }

  try {
    const payload = jwt.verify(token, jwtSecret);
    const user = await userService.getUserByAuthId(payload.userId);

    if (!user || !user.is_active) {
      return next(new ApiError(401, "Sesión inválida"));
    }

    const userBusinessId = requireActorBusinessId(user);
    if (Number(payload.businessId) !== userBusinessId) {
      return next(new ApiError(401, "El contexto de negocio de la sesión es inválido"));
    }

    let effectiveUser = userService.sanitizeUser(user);
    let effectiveBusinessId = userBusinessId;

    if (payload.supportSessionId !== null && payload.supportSessionId !== undefined) {
      if (normalizeRole(user.role) !== "superusuario") {
        return next(new ApiError(403, "Acceso denegado"));
      }

      const supportSession = await userService.getSupportSessionById(Number(payload.supportSessionId), user.id);
      if (!supportSession) {
        return next(new ApiError(401, "La sesión de soporte es inválida o ha expirado"));
      }

      effectiveBusinessId = Number(supportSession.target_business_id);
      effectiveUser = {
        ...effectiveUser,
        business_id: effectiveBusinessId,
        business_name: supportSession.target_business_name,
        business_slug: supportSession.target_business_slug,
        pos_type: supportSession.target_business_pos_type,
        support_session_id: Number(supportSession.id),
        support_context: {
          session_id: Number(supportSession.id),
          actor_user_id: Number(supportSession.actor_user_id),
          target_user_id: Number(supportSession.target_user_id),
          actor_business_id: Number(supportSession.actor_business_id),
          business_id: effectiveBusinessId,
          business_name: supportSession.target_business_name,
          business_slug: supportSession.target_business_slug,
          pos_type: supportSession.target_business_pos_type,
          reason: supportSession.reason || "",
          started_at: supportSession.started_at,
          expires_at: supportSession.expires_at
        }
      };
    }

    req.user = effectiveUser;
    req.auth = {
      user_id: payload.userId,
      role: payload.role,
      business_id: effectiveBusinessId,
      branch_id: payload.branch_id ?? null,
    };

    await assertBusinessAccessAllowed(effectiveUser);

    next();
  } catch (error) {
    // Solo el token invalido o vencido es 401: con la base caida la app debe reintentar, no cerrar la sesion.
    next(error instanceof jwt.JsonWebTokenError ? new ApiError(401, "Sesión expirada") : error);
  }
}

function requireRole(roles) {
  return (req, res, next) => {
    if (!req.user) {
      return next(new ApiError(401, "Autenticación requerida"));
    }

    const allowedRoles = roles.map(normalizeRole);
    const userRole = normalizeRole(req.user.role);

    if (!allowedRoles.includes(userRole)) {
      return next(new ApiError(403, "Acceso denegado"));
    }

    next();
  };
}

function requirePosType(posTypes) {
  const allowed = new Set(posTypes);
  return (req, res, next) => {
    if (!req.user) {
      return next(new ApiError(401, "Autenticación requerida"));
    }

    if (!allowed.has(req.user.pos_type)) {
      return next(new ApiError(403, "Acceso denegado"));
    }

    next();
  };
}

// Reabastecer / ajustes de existencias: 403 en giros sin control de stock (Restaurante).
function requireStockControl(req, res, next) {
  if (!req.user) {
    return next(new ApiError(401, "Autenticación requerida"));
  }

  if (!controlsStock(req.user.pos_type)) {
    return next(new ApiError(403, "Acceso denegado"));
  }

  next();
}

function hasClinicalAccess(user) {
  return ["superusuario", "admin", "clinico"].includes(normalizeRole(user?.role) || "");
}

function requireClinicalAccess(req, res, next) {
  if (!req.user) {
    return next(new ApiError(401, "Autenticación requerida"));
  }

  if (!hasClinicalAccess(req.user)) {
    return next(new ApiError(403, "Acceso denegado"));
  }

  next();
}

// Acceso clinico, mas los roles de caja indicados solo en giros con consultorio.
function requireClinicalAccessOr(roles) {
  return (req, res, next) => {
    if (req.user && isClinicalPos(req.user.pos_type) && roles.includes(normalizeRole(req.user.role))) {
      return next();
    }
    return requireClinicalAccess(req, res, next);
  };
}

const requireClinicalPos = requirePosType([...CLINICAL_POS_TYPES]);

module.exports = {
  requireAuth,
  requireRole,
  requirePosType,
  requireStockControl,
  requireClinicalAccess,
  requireClinicalAccessOr,
  requireClinicalPos,
  hasClinicalAccess,
};
