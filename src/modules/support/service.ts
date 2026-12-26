import type { AuthUser } from '../../middleware/auth';
import { AppError } from '../../middleware/errorHandler';
import { buildDeterministicAnswer } from './fallback';
import { runGeminiSupport } from './gemini';
import { extractOrderIdFromQuestion, type AskSupportInput } from './schemas';
import {
  executeAllSupportTools,
  type DelayReason,
  type SupportEvidence,
  type SupportToolName,
} from './tools';

export interface SupportAskResponse {
  answer: string;
  order_id: string;
  status: string;
  delay_reason: DelayReason;
  eta_seconds: number;
  evidence: SupportEvidence;
  tools_called: SupportToolName[];
  mode: 'gemini' | 'deterministic_fallback';
}

export async function askSupport(
  user: AuthUser,
  input: AskSupportInput
): Promise<SupportAskResponse> {
  const orderId = input.order_id ?? extractOrderIdFromQuestion(input.question);
  if (!orderId) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Provide order_id or include an order UUID in the question'
    );
  }

  const evidence = await executeAllSupportTools(orderId);
  if (!evidence) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }

  const isAllowed = user.role === 'admin' || evidence.order.customer_id === user.sub;
  if (!isAllowed) {
    throw new AppError(403, 'FORBIDDEN', 'You do not have permission to ask about this order');
  }

  const geminiResult = await runGeminiSupport({
    orderId,
    question: input.question,
    baselineEvidence: evidence,
  });

  if (geminiResult) {
    // Top-level status and delay_reason ALWAYS come directly from DB tool output.
    return {
      answer: geminiResult.answer,
      order_id: evidence.order.id,
      status: evidence.order.status,
      delay_reason: evidence.delay.delay_reason,
      eta_seconds: evidence.rider_eta.eta_seconds,
      evidence,
      tools_called: geminiResult.tools_called,
      mode: 'gemini',
    };
  }

  const fallbackResult = buildDeterministicAnswer(input.question, evidence);
  return {
    answer: fallbackResult.answer,
    order_id: evidence.order.id,
    status: evidence.order.status,
    delay_reason: evidence.delay.delay_reason,
    eta_seconds: evidence.rider_eta.eta_seconds,
    evidence,
    tools_called: fallbackResult.tools_called,
    mode: 'deterministic_fallback',
  };
}
