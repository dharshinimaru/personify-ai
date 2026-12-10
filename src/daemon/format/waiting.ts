/** How a held call is told to an agent that cannot ask you itself. */
export const waiting = (question: string): string => (question.startsWith("Personify") ? question : `Waiting on the user to approve: ${question}`);
