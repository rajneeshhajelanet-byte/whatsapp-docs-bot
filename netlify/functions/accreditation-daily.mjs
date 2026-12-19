// Daily 09:00 IST: tell each active NAAC coordinator how many records wait for approval.
// Outside the 24-hour WhatsApp window this needs an approved template (WA_TEMPLATE_APPROVAL_SUMMARY);
// without one, a free-form message is attempted (WhatsApp only delivers it inside the window).

import { getInstitutes } from "./lib/data.mjs";
import { listActiveCoordinators } from "./lib/staff-members.mjs";
import {
  adminReviewLink,
  coordinatorListText,
  listAwaitingApproval,
  notifyWhatsApp,
  rememberCoordinatorList,
} from "./lib/accreditation-review.mjs";

export async function sendDailyApprovalSummaries() {
  const institutes = await getInstitutes();
  // Active NAAC coordinators from the Staff members screen (staff_members, role naac_coordinator).
  const coordinators = (await listActiveCoordinators(Object.keys(institutes)))
    .map((member) => ({ collegeCode: member.instituteId, phone: member.phone }));
  const results = [];
  const waitingByCollege = new Map();
  for (const user of coordinators) {
    if (!waitingByCollege.has(user.collegeCode)) waitingByCollege.set(user.collegeCode, await listAwaitingApproval(user.collegeCode));
    const waiting = waitingByCollege.get(user.collegeCode);
    if (!waiting.length) continue;
    const collegeName = institutes[user.collegeCode];
    // APPROVE ALL / APPROVE 3 in a reply refer to exactly these records.
    await rememberCoordinatorList(user.phone, waiting);
    const template = process.env.WA_TEMPLATE_APPROVAL_SUMMARY
      ? { name: process.env.WA_TEMPLATE_APPROVAL_SUMMARY, params: [String(waiting.length), collegeName, adminReviewLink()] }
      : null;
    const sent = await notifyWhatsApp(user.collegeCode, user.phone, coordinatorListText(waiting, collegeName), template);
    results.push({ collegeCode: user.collegeCode, waiting: waiting.length, sent });
  }
  return results;
}

export default async () => {
  const results = await sendDailyApprovalSummaries();
  console.log("Accreditation daily summaries", JSON.stringify(results));
  return Response.json({ sent: results.filter((r) => r.sent).length, coordinators: results.length });
};

export const config = { schedule: "30 3 * * *" };
