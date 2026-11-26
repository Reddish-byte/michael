export const STATUSES = [
  'draft', 'submitted', 'under_review', 'awaiting_clarification', 'quotation_in_preparation',
  'quotation_issued', 'awaiting_acceptance', 'awaiting_payment', 'deposit_paid', 'in_progress',
  'awaiting_client_feedback', 'completed', 'cancelled',
] as const;
export type Status = (typeof STATUSES)[number];

export const STATUS_LABEL: Record<Status, string> = {
  draft: 'Draft', submitted: 'Submitted', under_review: 'Under review', awaiting_clarification: 'Awaiting clarification',
  quotation_in_preparation: 'Quotation in preparation', quotation_issued: 'Quotation issued', awaiting_acceptance: 'Awaiting acceptance',
  awaiting_payment: 'Awaiting payment', deposit_paid: 'Deposit paid', in_progress: 'In progress',
  awaiting_client_feedback: 'Awaiting client feedback', completed: 'Completed', cancelled: 'Cancelled',
};

/** Allowed transitions. Who may trigger which is enforced by the route layer. */
export const TRANSITIONS: Record<Status, Status[]> = {
  draft: ['submitted', 'cancelled'],
  submitted: ['under_review', 'cancelled'],
  under_review: ['awaiting_clarification', 'quotation_in_preparation', 'cancelled'],
  awaiting_clarification: ['under_review', 'cancelled'],
  quotation_in_preparation: ['quotation_issued', 'under_review', 'cancelled'],
  quotation_issued: ['awaiting_acceptance', 'awaiting_payment', 'quotation_in_preparation', 'cancelled'],
  awaiting_acceptance: ['awaiting_payment', 'quotation_in_preparation', 'cancelled'],
  awaiting_payment: ['deposit_paid', 'quotation_in_preparation', 'cancelled'],
  deposit_paid: ['in_progress', 'cancelled'],
  in_progress: ['awaiting_client_feedback', 'completed', 'cancelled'],
  awaiting_client_feedback: ['in_progress', 'completed'],
  completed: [],
  cancelled: [],
};

export function canTransition(from: Status, to: Status): boolean {
  return TRANSITIONS[from]?.includes(to) ?? false;
}

/** Statuses in which the client may still edit questionnaire answers. */
export const CLIENT_EDITABLE: Status[] = ['draft', 'awaiting_clarification'];
