import { getServerSarvamSamvaadConfig } from '@/lib/env';

export interface SarvamSamvaadOutboundResult {
  ok: boolean;
  provider: 'sarvam_samvaad';
  providerAttemptId: string | null;
  status:
    | 'initiated'
    | 'reconciliation_required'
    | 'insufficient_balance'
    | 'not_configured'
    | 'provider_error';
  httpStatus?: number;
  errorCode?: string;
  message: string;
  reconciliationRequired: boolean;
}

/**
 * Initiates a live outbound phone call via Sarvam AI Samvaad Instant Outbound Call API:
 *   POST https://apps.sarvam.ai/api/outbounds/v1/orgs/{org_id}/workspaces/{workspace_id}/outbounds
 * Uses the Sarvam-provisioned telephony number (+918064264459) and published Nila agent.
 */
export async function initiateSarvamSamvaadOutboundCall(
  params: {
    attemptId: string;
    toPhoneE164: string;
    webhookUrl?: string | null;
    timeoutMs?: number;
  },
  fetchImpl: typeof fetch = fetch
): Promise<SarvamSamvaadOutboundResult> {
  const cfg = getServerSarvamSamvaadConfig();
  if (!cfg.isConfigured) {
    return {
      ok: false,
      provider: 'sarvam_samvaad',
      providerAttemptId: null,
      status: 'not_configured',
      message:
        'Sarvam Samvaad outbound config is incomplete (requires ORG_ID, WORKSPACE_ID, APP_ID, CONNECTION_ID, PHONE_NUMBER, and API_KEY).',
      reconciliationRequired: false,
    };
  }

  const endpoint = `https://apps.sarvam.ai/api/outbounds/v1/orgs/${encodeURIComponent(
    cfg.orgId
  )}/workspaces/${encodeURIComponent(cfg.workspaceId)}/outbounds`;

  const payload: Record<string, unknown> = {
    app_config: {
      app_id: cfg.appId,
      app_version: cfg.appVersion,
      connection_config: {
        connection_id: cfg.connectionId,
        agent_phone_number: cfg.phoneNumber,
      },
    },
    user_config: {
      user_phone_number: params.toPhoneE164,
    },
  };

  if (params.webhookUrl && params.webhookUrl.startsWith('https://')) {
    payload.webhook_config = {
      url: params.webhookUrl,
    };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), params.timeoutMs ?? 15000);

  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': cfg.apiKey,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    clearTimeout(timeout);

    const json = (await res.json().catch(() => ({}))) as {
      attempt_id?: string;
      id?: string;
      message?: string;
      detail?: string | Array<{ msg?: string }>;
      error?: string;
    };

    const providerAttemptId = json.attempt_id || json.id || null;

    if (res.ok && providerAttemptId) {
      return {
        ok: true,
        provider: 'sarvam_samvaad',
        providerAttemptId,
        status: 'initiated',
        httpStatus: res.status,
        message: `Sarvam Samvaad outbound call initiated from ${cfg.phoneNumber} to ${params.toPhoneE164} (attempt_id: ${providerAttemptId}).`,
        reconciliationRequired: false,
      };
    }

    const detailStr = Array.isArray(json.detail)
      ? json.detail.map((d) => d.msg || JSON.stringify(d)).join('; ')
      : typeof json.detail === 'string'
        ? json.detail
        : json.detail
          ? JSON.stringify(json.detail)
          : '';
    const rawErr =
      json.error ?? (detailStr || json.message || `Sarvam Samvaad API returned HTTP ${res.status}`);
    const errMsg = typeof rawErr === 'string' ? rawErr : JSON.stringify(rawErr);
    const lower = errMsg.toLowerCase();
    const isInsufficientBalance =
      res.status === 402 ||
      lower.includes('balance') ||
      lower.includes('credit') ||
      lower.includes('wallet');

    return {
      ok: false,
      provider: 'sarvam_samvaad',
      providerAttemptId,
      status: isInsufficientBalance ? 'insufficient_balance' : 'provider_error',
      httpStatus: res.status,
      errorCode: `HTTP_${res.status}`,
      message: errMsg,
      reconciliationRequired: res.status >= 500,
    };
  } catch (err) {
    clearTimeout(timeout);
    const isTimeout =
      err instanceof Error &&
      (err.name === 'AbortError' || err.message.toLowerCase().includes('timeout'));
    return {
      ok: false,
      provider: 'sarvam_samvaad',
      providerAttemptId: null,
      status: isTimeout ? 'reconciliation_required' : 'provider_error',
      errorCode: isTimeout ? 'SUBMISSION_TIMEOUT' : 'NETWORK_ERROR',
      message: isTimeout
        ? 'Sarvam Samvaad call request timed out; verify call status before redialing.'
        : err instanceof Error
          ? err.message
          : 'Sarvam Samvaad outbound call failed',
      reconciliationRequired: true,
    };
  }
}
