import { NextResponse, type NextRequest } from 'next/server';
import { DEFAULT_WORKSPACE_SLUG } from '@/lib/env';
import { getServerAutomationSupabaseClient } from '@/lib/n8n/auth';
import type {
  CallAttempt,
  CallAttemptStatus,
  CallOutcome,
  Lead,
  LeadTemperature,
  Workspace,
} from '@/types/crm';

export const runtime = 'nodejs';

function pickString(...values: unknown[]): string | null {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) {
      return v.trim();
    }
  }
  return null;
}

function pickNumber(...values: unknown[]): number | null {
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim() && Number.isFinite(Number(v))) {
      return Number(v);
    }
  }
  return null;
}

function normalizePhoneTail(raw: string | null): string | null {
  if (!raw) return null;
  const digits = raw.replace(/\D/g, '');
  if (digits.length >= 10) return `+91${digits.slice(-10)}`;
  return null;
}

function classifyStatusAndOutcome(
  rawStatus: string | null,
  summary: string | null,
  extractedVars: Record<string, unknown>
): {
  attemptStatus: CallAttemptStatus;
  outcome: CallOutcome;
  temperature: LeadTemperature;
  doNotCall: boolean;
  qualificationReason: string;
} {
  const s = (rawStatus || '').toUpperCase();
  const text = `${summary || ''} ${JSON.stringify(extractedVars || {})}`.toLowerCase();

  const doNotCall =
    /\b(do not call|don't call|dont call|stop calling|not interested at all|remove my number|dnc)\b/i.test(
      text
    ) ||
    extractedVars.do_not_call === true ||
    String(extractedVars.do_not_call || '').toLowerCase() === 'true';

  if (doNotCall) {
    return {
      attemptStatus: 'COMPLETED',
      outcome: 'DO_NOT_CALL',
      temperature: 'COLD',
      doNotCall: true,
      qualificationReason: 'Lead requested Do Not Call during Sarvam call.',
    };
  }

  if (s.includes('NO_ANSWER') || s.includes('NO-ANSWER') || s.includes('UNANSWERED') || s.includes('MISSED')) {
    return {
      attemptStatus: 'NO_ANSWER',
      outcome: 'NO_ANSWER',
      temperature: 'UNQUALIFIED',
      doNotCall: false,
      qualificationReason: 'Call was not answered.',
    };
  }
  if (s.includes('BUSY') || s.includes('REJECTED') || s.includes('DECLINED')) {
    return {
      attemptStatus: 'BUSY',
      outcome: 'BUSY',
      temperature: 'UNQUALIFIED',
      doNotCall: false,
      qualificationReason: 'Line was busy or call declined.',
    };
  }
  if (s.includes('FAIL') || s.includes('ERROR') || s.includes('CANCEL')) {
    return {
      attemptStatus: 'FAILED',
      outcome: 'FAILED',
      temperature: 'UNQUALIFIED',
      doNotCall: false,
      qualificationReason: `Call ended with provider status: ${rawStatus || 'FAILED'}.`,
    };
  }

  const wantsCallback =
    /\b(call back|callback|call later|call tomorrow|busy right now|call me at|evening|tomorrow)\b/i.test(
      text
    ) || Boolean(extractedVars.callback_time || extractedVars.callback_at);

  const explicitTemp = pickString(
    extractedVars.lead_temperature,
    extractedVars.temperature,
    extractedVars.qualification,
    extractedVars.interest_level
  )?.toUpperCase();

  let temperature: LeadTemperature = 'WARM';
  if (explicitTemp && ['HOT', 'WARM', 'COLD', 'UNQUALIFIED'].includes(explicitTemp)) {
    temperature = explicitTemp as LeadTemperature;
  } else if (/\b(interested|ready|send quote|book|demo|pricing|budget|meta ads|google ads|website|seo|yes)\b/i.test(text)) {
    temperature = /\b(urgent|today|this week|ready|book|demo|callback)\b/i.test(text) ? 'HOT' : 'WARM';
  } else if (/\b(not interested|no need|already have|wrong number)\b/i.test(text)) {
    temperature = 'COLD';
  } else if (!summary) {
    temperature = 'UNQUALIFIED';
  }

  const outcome: CallOutcome = wantsCallback ? 'CALLBACK_REQUESTED' : 'CONNECTED';
  const qualificationReason =
    pickString(extractedVars.qualification_reason, extractedVars.reason) ||
    (summary ? summary.slice(0, 220) : `Sarvam call completed (${rawStatus || 'COMPLETED'}).`);

  return {
    attemptStatus: 'COMPLETED',
    outcome,
    temperature,
    doNotCall: false,
    qualificationReason,
  };
}

export async function GET() {
  return NextResponse.json({
    ok: true,
    endpoint: 'sarvam-call-outcome-webhook',
    status: 'ready',
  });
}

export async function POST(request: NextRequest) {
  try {
    const rawBody = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const nested =
      (rawBody.data as Record<string, unknown> | undefined) ||
      (rawBody.payload as Record<string, unknown> | undefined) ||
      (rawBody.event_data as Record<string, unknown> | undefined) ||
      {};

    const providerAttemptId = pickString(
      rawBody.attempt_id,
      nested.attempt_id,
      rawBody.outbound_id,
      nested.outbound_id,
      rawBody.interaction_id,
      nested.interaction_id,
      rawBody.call_id,
      nested.call_id,
      rawBody.id,
      nested.id
    );

    const rawPhone = pickString(
      rawBody.user_phone_number,
      nested.user_phone_number,
      (rawBody.user_config as Record<string, unknown> | undefined)?.user_phone_number,
      (nested.user_config as Record<string, unknown> | undefined)?.user_phone_number,
      rawBody.to,
      nested.to,
      rawBody.customer_number,
      nested.customer_number,
      rawBody.phone_number,
      nested.phone_number
    );
    const phoneE164 = normalizePhoneTail(rawPhone);

    const rawStatus = pickString(
      rawBody.status,
      nested.status,
      rawBody.call_status,
      nested.call_status,
      rawBody.disposition,
      nested.disposition,
      rawBody.event,
      rawBody.event_type,
      'COMPLETED'
    );

    const durationSeconds = Math.max(
      0,
      Math.round(
        pickNumber(
          rawBody.duration_seconds,
          nested.duration_seconds,
          rawBody.duration,
          nested.duration,
          rawBody.call_duration,
          nested.call_duration
        ) ?? 0
      )
    );

    const analysis =
      (rawBody.analysis as Record<string, unknown> | undefined) ||
      (nested.analysis as Record<string, unknown> | undefined) ||
      (rawBody.post_call_analysis as Record<string, unknown> | undefined) ||
      (nested.post_call_analysis as Record<string, unknown> | undefined) ||
      {};

    const extractedVars =
      (rawBody.extracted_variables as Record<string, unknown> | undefined) ||
      (nested.extracted_variables as Record<string, unknown> | undefined) ||
      (rawBody.variables as Record<string, unknown> | undefined) ||
      (nested.variables as Record<string, unknown> | undefined) ||
      analysis;

    const summary = pickString(
      rawBody.summary,
      nested.summary,
      rawBody.call_summary,
      nested.call_summary,
      analysis.summary,
      analysis.call_summary
    );

    const rawTranscript = rawBody.transcript ?? nested.transcript ?? rawBody.messages ?? nested.messages;
    const transcriptText =
      typeof rawTranscript === 'string'
        ? rawTranscript.trim()
        : Array.isArray(rawTranscript)
          ? rawTranscript
              .map((m) => {
                if (typeof m === 'string') return m;
                if (m && typeof m === 'object') {
                  const obj = m as Record<string, unknown>;
                  const role = pickString(obj.role, obj.speaker) || 'speaker';
                  const text = pickString(obj.text, obj.content, obj.message) || '';
                  return text ? `${role}: ${text}` : '';
                }
                return '';
              })
              .filter(Boolean)
              .join('\n')
          : null;

    const supabase = await getServerAutomationSupabaseClient();
    const { data: wsData } = await supabase
      .from('workspaces')
      .select('*')
      .eq('slug', DEFAULT_WORKSPACE_SLUG)
      .maybeSingle();

    const workspace = wsData as Workspace | null;
    if (!workspace) {
      return NextResponse.json({ ok: false, error: 'Workspace not found' }, { status: 404 });
    }

    // 1. Find matching call_attempt by provider_request_uuid first
    let attempt: CallAttempt | null = null;
    if (providerAttemptId) {
      const { data: byUuid } = await supabase
        .from('call_attempts')
        .select('*')
        .eq('workspace_id', workspace.id)
        .eq('provider_request_uuid', providerAttemptId)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      attempt = (byUuid as CallAttempt | null) ?? null;
    }

    // 2. Fallback: find lead by phone_e164, then latest call_attempt for that lead
    let lead: Lead | null = null;
    if (attempt) {
      const { data: leadRow } = await supabase
        .from('leads')
        .select('*')
        .eq('workspace_id', workspace.id)
        .eq('id', attempt.lead_id)
        .maybeSingle();
      lead = (leadRow as Lead | null) ?? null;
    } else if (phoneE164) {
      const { data: leadRow } = await supabase
        .from('leads')
        .select('*')
        .eq('workspace_id', workspace.id)
        .eq('phone_e164', phoneE164)
        .order('updated_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      lead = (leadRow as Lead | null) ?? null;

      if (lead) {
        const { data: latestAttempt } = await supabase
          .from('call_attempts')
          .select('*')
          .eq('workspace_id', workspace.id)
          .eq('lead_id', lead.id)
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle();
        attempt = (latestAttempt as CallAttempt | null) ?? null;
      }
    }

    if (!lead) {
      return NextResponse.json(
        {
          ok: true,
          matched: false,
          message: 'Webhook received, but no matching lead or call attempt was found.',
          providerAttemptId,
          phoneE164,
        },
        { status: 200 }
      );
    }

    const nowIso = new Date().toISOString();
    const classified = classifyStatusAndOutcome(rawStatus, summary || transcriptText, extractedVars);
    const finalSummary =
      summary ||
      (transcriptText ? transcriptText.slice(0, 400) : null) ||
      `Sarvam call ${classified.outcome} (${durationSeconds}s).`;

    // 3. Update call_attempt (or create one if missing)
    const attemptId = attempt?.id ?? crypto.randomUUID();
    const callbackAt =
      classified.outcome === 'CALLBACK_REQUESTED'
        ? new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString()
        : lead.callback_at ?? null;

    const structuredExtraction = {
      ...(attempt?.structured_extraction ?? {}),
      agent_name: workspace.agent_name || 'Nila',
      transcript_highlights: transcriptText
        ? transcriptText.split('\n').filter(Boolean).slice(0, 8)
        : attempt?.structured_extraction?.transcript_highlights ?? [],
    };

    if (attempt) {
      await supabase
        .from('call_attempts')
        .update({
          status: classified.attemptStatus,
          call_outcome: classified.outcome,
          proposed_temperature: classified.temperature,
          applied_temperature: classified.temperature,
          qualification_reason: classified.qualificationReason,
          provider_raw_status: rawStatus || classified.attemptStatus,
          duration_seconds: durationSeconds,
          summary: finalSummary,
          structured_extraction: structuredExtraction,
          opt_out_requested: classified.doNotCall,
          callback_requested_at: classified.outcome === 'CALLBACK_REQUESTED' ? callbackAt : null,
          ended_at: nowIso,
          reconciliation_required: false,
        })
        .eq('workspace_id', workspace.id)
        .eq('id', attempt.id);
    } else {
      await supabase.from('call_attempts').insert({
        id: attemptId,
        workspace_id: workspace.id,
        lead_id: lead.id,
        attempt_number: Math.max(1, lead.attempts_count || 1),
        agent_name: workspace.agent_name || 'Nila',
        provider: 'sarvam_samvaad',
        provider_call_sid: providerAttemptId,
        provider_request_uuid: providerAttemptId,
        provider_raw_status: rawStatus || classified.attemptStatus,
        reconciliation_required: false,
        direction: 'OUTBOUND',
        status: classified.attemptStatus,
        call_outcome: classified.outcome,
        proposed_temperature: classified.temperature,
        applied_temperature: classified.temperature,
        qualification_reason: classified.qualificationReason,
        duration_seconds: durationSeconds,
        summary: finalSummary,
        structured_extraction: structuredExtraction,
        opt_out_requested: classified.doNotCall,
        callback_requested_at: classified.outcome === 'CALLBACK_REQUESTED' ? callbackAt : null,
        started_at: nowIso,
        ended_at: nowIso,
      });
    }

    // 4. Update lead record in CRM
    await supabase
      .from('leads')
      .update({
        latest_call_outcome: classified.outcome,
        lead_temperature: classified.temperature,
        qualification_reason: classified.qualificationReason,
        call_summary: finalSummary,
        last_call_at: nowIso,
        callback_at: callbackAt,
        do_not_call: lead.do_not_call || classified.doNotCall,
        sync_status: 'PENDING',
      })
      .eq('workspace_id', workspace.id)
      .eq('id', lead.id);

    // 5. Mark active call_queue_jobs as COMPLETED
    await supabase
      .from('call_queue_jobs')
      .update({
        status: classified.attemptStatus === 'FAILED' ? 'FAILED' : 'COMPLETED',
        call_attempt_id: attemptId,
        last_error: classified.attemptStatus === 'FAILED' ? finalSummary : null,
      })
      .eq('workspace_id', workspace.id)
      .eq('lead_id', lead.id)
      .in('status', ['PENDING', 'CLAIMED', 'DIALING', 'RECONCILING']);

    // 6. Create follow-up task for HOT / WARM / CALLBACK_REQUESTED leads
    if (
      classified.temperature === 'HOT' ||
      classified.temperature === 'WARM' ||
      classified.outcome === 'CALLBACK_REQUESTED'
    ) {
      await supabase.from('follow_up_tasks').upsert(
        {
          workspace_id: workspace.id,
          lead_id: lead.id,
          source_call_attempt_id: attemptId,
          task_type: classified.outcome === 'CALLBACK_REQUESTED' ? 'FOUNDER_CALLBACK' : 'QUOTE_FOLLOW_UP',
          title:
            classified.outcome === 'CALLBACK_REQUESTED'
              ? `Founder callback for ${lead.full_name}`
              : `Follow up with ${classified.temperature} lead ${lead.full_name}`,
          status: 'OPEN',
          due_at: callbackAt || new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
          notes: `${classified.temperature} lead (${classified.outcome}): ${finalSummary}`,
          idempotency_key: `sarvam-followup:${attemptId}`,
        },
        { onConflict: 'workspace_id,idempotency_key' }
      );
    }

    // 7. Enqueue fresh Google Sheet write-back job so Workflow 2 writes J:T automatically
    await supabase.from('sheet_sync_jobs').upsert(
      {
        workspace_id: workspace.id,
        lead_id: lead.id,
        call_attempt_id: attemptId,
        sheet_id: lead.sheet_id,
        sheet_tab: lead.sheet_tab,
        sheet_row_number: lead.sheet_row_number,
        operation: 'WRITE_BACK_OUTCOME',
        status: 'PENDING',
        payload: {
          crm_lead_id: lead.id,
          external_lead_id: lead.external_lead_id,
          outcome: classified.outcome,
          temperature: classified.temperature,
          duration_seconds: durationSeconds,
        },
        attempts: 0,
        max_attempts: 5,
        next_attempt_at: nowIso,
        idempotency_key: `sheet-sync:outcome:${attemptId}:${classified.outcome}`,
      },
      { onConflict: 'workspace_id,idempotency_key' }
    );

    return NextResponse.json({
      ok: true,
      matched: true,
      leadId: lead.id,
      externalLeadId: lead.external_lead_id,
      attemptId,
      outcome: classified.outcome,
      temperature: classified.temperature,
      durationSeconds,
    });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : 'Webhook processing failed' },
      { status: 500 }
    );
  }
}
