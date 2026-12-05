// Seeds a starter question bank and v1 prompts. Run: npm run seed
import { connectDb, disconnectDb } from '../src/core/db.js';
import { Prompt, Question } from '../src/core/models.js';

const bank: Record<string, string[]> = {
  'Software Engineer': [
    'Tell me about yourself and a project you are proud of.',
    'Explain the difference between a process and a thread.',
    'How would you find duplicates in a large list of numbers? What is the time complexity?',
    'Walk me through what happens when you type a URL in the browser.',
    'Tell me about a bug that took you a long time to fix. How did you find it?',
    'Describe a time you disagreed with a teammate. What did you do?',
  ],
  'Data Analyst': [
    'Tell me about yourself and why you like working with data.',
    'What is the difference between an inner join and a left join?',
    'How would you handle missing values in a dataset?',
    'A metric dropped 20% last week. How would you investigate?',
    'Explain a chart or dashboard you built and the decision it supported.',
    'Tell me about a time you explained data to a non-technical person.',
  ],
};

await connectDb();
for (const [role, qs] of Object.entries(bank)) {
  for (const level of ['intern', 'fresher', 'junior']) {
    for (const text of qs) await Question.updateOne({ role, level, text }, { $setOnInsert: { role, level, text, active: true } }, { upsert: true });
  }
}
await Prompt.updateOne(
  { kind: 'interviewer', version: 1 },
  { $setOnInsert: { text: 'You are Aria, a friendly but professional interviewer at a well-known Indian tech company.', active: true } },
  { upsert: true },
);
console.log('seeded');
await disconnectDb();
