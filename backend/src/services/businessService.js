const crypto = require("crypto");
const pool = require("../db/pool");
const ApiError = require("../utils/ApiError");
const { isSuperUser, requireActorBusinessId } = require("../utils/tenant");
const { resolveBusinessClassification } = require("../utils/business");
const {
  mapBusinessSubscription,
  getBusinessSubscriptionSummary,
  initializeBusinessSubscriptionForNewBusiness,
  updateBusinessSubscription,
  registerBusinessSubscriptionPayment
} = require("./businessSubscriptionService");
const { loadStampsForBusiness, listStampMovementsForBusiness } = require("./stampService");
const { seedInitialCatalogInSavepoint } = require("./initialCatalogSeedService");
const { sendTrialWelcomeEmail } = require("./emailService");

function slugify(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

function resolveBusinessPayload(payload) {
  const name = payload.name?.trim();
  const classification = resolveBusinessClassification(payload);
  const businessType = classification.business_type;
  const posType = classification.pos_type?.trim();

  if (!name) throw new ApiError(400, "Business name is required");
  if (!businessType) throw new ApiError(400, "Business type is required");
  if (businessType === "Otro" && !posType) throw new ApiError(400, "POS type is required when business type is Otro");
  if (!posType) throw new ApiError(400, "Business POS type is required");

  return { name, businessType, posType };
}

async function listBusinesses(actor) {
  const params = [];
  let whereClause = "";

  if (!isSuperUser(actor)) {
    params.push(requireActorBusinessId(actor));
    whereClause = "WHERE businesses.id = $1";
  }

  const { rows } = await pool.query(
    `SELECT
       businesses.*,
       COUNT(users.id)::int AS user_count,
       COALESCE(MAX(company_profiles.stamps_available), 0)::int AS stamps_available,
       MAX(company_profiles.stamps_used)::int AS stamps_used,
       bs.plan_type,
       bs.billing_anchor_date,
       bs.next_payment_date,
       bs.last_payment_date,
       bs.last_payment_note,
       bs.grace_period_days,
       bs.enforcement_enabled,
       bs.manual_adjustment_reason,
       bs.plan_name,
       bs.subscription_amount,
       bs.subscription_currency,
       bs.payment_provider,
       bs.extra_branches_count,
       COALESCE(branch_counts.total_branches, 0) AS branch_count
     FROM businesses
     LEFT JOIN users ON users.business_id = businesses.id
     LEFT JOIN company_profiles ON company_profiles.business_id = businesses.id
       AND company_profiles.profile_key = 'default'
     LEFT JOIN business_subscriptions bs ON bs.business_id = businesses.id
     LEFT JOIN (
       SELECT business_id, COUNT(*)::int AS total_branches
       FROM branches
       WHERE is_active = TRUE
       GROUP BY business_id
     ) branch_counts ON branch_counts.business_id = businesses.id
     ${whereClause}
     GROUP BY
       businesses.id,
       bs.business_id,
       bs.plan_type,
       bs.billing_anchor_date,
       bs.next_payment_date,
       bs.last_payment_date,
       bs.last_payment_note,
       bs.grace_period_days,
       bs.enforcement_enabled,
       bs.manual_adjustment_reason,
       bs.plan_name,
       bs.subscription_amount,
       bs.subscription_currency,
       bs.payment_provider,
       bs.extra_branches_count,
       branch_counts.total_branches
     ORDER BY businesses.name ASC`,
    params
  );

  return rows.map((row) => ({
    ...row,
    stamps_available: Number(row.stamps_available || 0),
    stamps_used: Number(row.stamps_used || 0),
    subscription: {
      ...mapBusinessSubscription({
        business_id: row.id,
        plan_type: row.plan_type,
        billing_anchor_date: row.billing_anchor_date,
        next_payment_date: row.next_payment_date,
        last_payment_date: row.last_payment_date,
        last_payment_note: row.last_payment_note,
        grace_period_days: row.grace_period_days,
        enforcement_enabled: row.enforcement_enabled,
        manual_adjustment_reason: row.manual_adjustment_reason
      }),
      plan_name: row.plan_name || null,
      subscription_amount: row.subscription_amount || null,
      subscription_currency: row.subscription_currency || "MXN",
      payment_provider: row.payment_provider || "manual",
      extra_branches_count: Number(row.extra_branches_count) || 0,
      branch_count: Number(row.branch_count) || 0
    }
  }));
}

async function createBusiness(payload, actor) {
  if (!isSuperUser(actor)) throw new ApiError(403, "Forbidden");
  const { name, businessType, posType } = resolveBusinessPayload(payload);

  const slugBase = slugify(payload.slug || name) || "negocio";
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    let slug = slugBase;
    let counter = 1;
    while (true) {
      const { rows } = await client.query("SELECT id FROM businesses WHERE slug = $1", [slug]);
      if (!rows[0]) break;
      counter += 1;
      slug = `${slugBase}-${counter}`;
    }

    const { rows } = await client.query(
      `INSERT INTO businesses (name, slug, business_type, pos_type, is_active, created_by, updated_by)
       VALUES ($1, $2, $3, $4, TRUE, $5, $5)
       RETURNING *`,
      [name, slug, businessType, posType, actor.id]
    );
    const business = rows[0];
    await client.query(
      `INSERT INTO company_profiles (business_id, profile_key, general_settings, is_active, created_by, updated_by)
       VALUES ($1, 'default', '{}'::jsonb, TRUE, $2, $2)`,
      [business.id, actor.id]
    );
    await initializeBusinessSubscriptionForNewBusiness(business, actor.id, true, client);

    const ownerEmail = payload.owner_email || payload.email || null;
    if (ownerEmail) {
      sendTrialWelcomeEmail(ownerEmail, {
        businessName: business.name,
        ownerName: payload.owner_name || payload.full_name || ownerEmail,
        email: ownerEmail,
        trialStartDate: new Date(),
        trialEndDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
      }).catch((emailError) => {
        console.error("[BUSINESS] Failed to send trial welcome email:", emailError.message);
      });
    }

    if (payload.plan_name) {
      await client.query(
        `UPDATE business_subscriptions SET plan_name = $1, updated_at = NOW() WHERE business_id = $2`,
        [String(payload.plan_name), business.id]
      );
    }

    if (payload.extra_branches && Number(payload.extra_branches) > 0) {
      await client.query(
        `UPDATE business_subscriptions
         SET extra_branches_count = $1, updated_at = NOW()
         WHERE business_id = $2`,
        [Number(payload.extra_branches), business.id]
      );
    }

    const branchCount = Math.max(1, Number(payload.branch_count) || 1);
    if (branchCount > 1) {
      for (let i = 2; i <= branchCount; i++) {
        await client.query(
          `INSERT INTO branches (business_id, name, pos_type, is_default, is_active, created_at, updated_at)
           VALUES ($1, $2, $3, FALSE, TRUE, NOW(), NOW())`,
          [business.id, `Sucursal ${i}`, business.pos_type]
        );
      }
    }

    const extraBranches = Math.max(0, Number(payload.extra_branches) || 0);
    if (extraBranches > 0) {
      for (let i = 0; i < extraBranches; i++) {
        await client.query(
          `INSERT INTO branches (business_id, name, pos_type, is_default, is_active, created_at, updated_at)
           VALUES ($1, $2, $3, FALSE, TRUE, NOW(), NOW())`,
          [business.id, `Sucursal extra ${i + 1}`, business.pos_type]
        );
      }
    }

    await client.query(
      `INSERT INTO users (
        username, email, full_name, password_hash, role, pos_type, business_id, is_active, must_change_password, password_changed_at
      ) VALUES ($1, $2, $3, $4, 'soporte', $5, $6, TRUE, TRUE, NOW())`,
      [`soporte_${business.slug}`, `soporte+${business.slug}@ankode.local`, `Soporte ${business.name}`, crypto.randomBytes(16).toString("hex"), business.pos_type, business.id]
    );
    // In a savepoint: a seed SQL error no longer aborts the transaction (and silently
    // turns the COMMIT into a ROLLBACK while the API answers success).
    await seedInitialCatalogInSavepoint(client, business);
    await client.query("COMMIT");
    return {
      ...business,
      subscription: await getBusinessSubscriptionSummary(business.id)
    };
  } catch (error) {
    await client.query("ROLLBACK");
    if (String(error.message || "").includes("duplicate")) throw new ApiError(409, "Business already exists");
    throw error;
  } finally {
    client.release();
  }
}

async function updateBusinessSubscriptionSettings(businessId, payload, actor) {
  return updateBusinessSubscription(businessId, payload, actor);
}

async function registerBusinessSubscriptionPaymentAction(businessId, payload, actor) {
  return registerBusinessSubscriptionPayment(businessId, payload, actor);
}

async function manualLoadBusinessStamps(businessId, payload, actor) {
  return loadStampsForBusiness(businessId, payload, actor);
}

async function listBusinessStampMovements(businessId, actor) {
  return listStampMovementsForBusiness(businessId, actor);
}

module.exports = {
  listBusinesses,
  createBusiness,
  updateBusinessSubscriptionSettings,
  registerBusinessSubscriptionPaymentAction,
  manualLoadBusinessStamps,
  listBusinessStampMovements
};
