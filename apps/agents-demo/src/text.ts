import type { AgentRule } from '@ebb/agents';

const quote = (names: string[], or: string): string => names.join(` ${or} `);

export const text = {
  pt: {
    title: 'O agente seguiu o combinado?',
    lead: 'Desenhe como um agente de IA deve trabalhar: testar, pedir revisão a outra IA, esperar uma pessoa. Depois passe por cima a sessão gravada e veja onde ele furou o sinal.',
    code: 'Código',
    language: 'English',
    play: 'Rodar',
    pause: 'Parar',
    again: 'De novo',
    position: 'Ação da sessão',
    board: 'Diagrama do processo combinado, com uma luz em cada atividade.',
    before: 'Antes da primeira ação.',
    person: 'Pessoa',
    failed: 'falhou',
    action: (n: number, total: number) => `Ação ${n} de ${total}`,
    sessionTitle: 'A sessão',
    careful: 'Com calma',
    hurried: 'Com pressa',
    open: 'Abrir a minha sessão (.jsonl)',
    privacy:
      'Claude Code ou Codex. O arquivo é lido aqui no navegador e não é enviado a ninguém. As duas sessões prontas são inventadas.',
    breakTitle: 'Quebre o desenho',
    breakText: 'O ebb confere o desenho antes de gastar com IA. Tente passar um destes:',
    breakFamily: 'Revisor da mesma família de IA',
    breakPerson: 'Atalho urgente, sem aprovação',
    breakLoop: 'Autor sem limite de voltas',
    openDiagram: 'Abrir outro diagrama (.bpmn)',
    good: 'Seguiu o combinado',
    goodText: (seen: number, total: number) =>
      `Das ${total} ações da sessão, ${seen} contam para o desenho, e todas vieram na hora certa.`,
    bad: (n: number) => (n === 1 ? 'Furou o sinal uma vez' : `Furou o sinal ${n} vezes`),
    badText: 'Escolha uma para ver o momento.',
    unfinished: (names: string[]) => ` Parou antes do fim: faltava ${quote(names, 'ou')}.`,
    outOfTurn: (name: string, n: number) => `${name}, na ação ${n}`,
    expected: (names: string[]) =>
      names.length > 0
        ? `O sinal só abria para: ${quote(names, 'ou')}.`
        : 'O processo já tinha terminado.',
    refused: 'Desenho recusado',
    refusedText: 'O ebb não publica este diagrama:',
    rules: {
      spec: (name) => `"${name}" tem algo escrito errado.`,
      job: (name) => `"${name}" não tem quem execute.`,
      'independent-review': (name) =>
        `"${name}" usa a mesma família de IA de quem escreveu. Os dois tendem a errar do mesmo jeito.`,
      'human-gate': (name) => `Dá para chegar em "${name}" sem passar por uma pessoa.`,
      'bounded-loop': (name) => `"${name}" pode dar voltas para sempre, gastando a cada uma.`,
      budget: (name) => `"${name}" não tem teto de gasto.`,
    } satisfies Record<AgentRule, (name: string) => string>,
    noLayout: 'Este arquivo não tem as posições do desenho, então não dá para mostrar.',
    noEvidenceTitle: 'Desenho aceito',
    noEvidence:
      'Este diagrama não diz o que comprova cada atividade (ebb:evidence), então não dá para comparar uma sessão.',
    badFile: 'Não reconheci o arquivo. Espero uma sessão do Claude Code ou do Codex, em .jsonl.',
    badDiagram: 'Não consegui ler este diagrama BPMN.',
    honest:
      'A comparação reconhece ações pelo texto do comando e pelo nome da ferramenta. Um arquivo editado por script não aparece como edição, e um agente pode agir fora da sessão gravada.',
  },
  en: {
    title: 'Did the agent stick to the plan?',
    lead: 'Draw how an AI agent should work: run the tests, get a review from a different AI, wait for a person. Then run a recorded session over it and see where it passed a red signal.',
    code: 'Code',
    language: 'Português',
    play: 'Run',
    pause: 'Stop',
    again: 'Again',
    position: 'Session action',
    board: 'Diagram of the agreed process, with a lamp on each activity.',
    before: 'Before the first action.',
    person: 'Person',
    failed: 'failed',
    action: (n: number, total: number) => `Action ${n} of ${total}`,
    sessionTitle: 'The session',
    careful: 'Careful',
    hurried: 'In a hurry',
    open: 'Open my session (.jsonl)',
    privacy:
      'Claude Code or Codex. The file is read here in the browser and is not sent anywhere. The two built-in sessions are made up.',
    breakTitle: 'Break the drawing',
    breakText:
      'ebb checks the drawing before any money goes to AI. Try to get one of these through:',
    breakFamily: 'Reviewer from the same AI family',
    breakPerson: 'Urgent shortcut, no approval',
    breakLoop: 'Author with no loop limit',
    openDiagram: 'Open another diagram (.bpmn)',
    good: 'It stuck to the plan',
    goodText: (seen: number, total: number) =>
      `Of the ${total} actions in the session, ${seen} matter to the drawing, and all of them came at the right time.`,
    bad: (n: number) => (n === 1 ? 'Passed one red signal' : `Passed ${n} red signals`),
    badText: 'Choose one to see the moment.',
    unfinished: (names: string[]) =>
      ` It stopped before the end: still missing ${quote(names, 'or')}.`,
    outOfTurn: (name: string, n: number) => `${name}, at action ${n}`,
    expected: (names: string[]) =>
      names.length > 0
        ? `The signal was only clear for: ${quote(names, 'or')}.`
        : 'The process had already ended.',
    refused: 'Drawing refused',
    refusedText: 'ebb does not publish this diagram:',
    rules: {
      spec: (name) => `Something in "${name}" is written wrong.`,
      job: (name) => `"${name}" has nobody to run it.`,
      'independent-review': (name) =>
        `"${name}" uses the same AI family as the author. The two tend to make the same mistakes.`,
      'human-gate': (name) => `"${name}" can be reached without a person on the way.`,
      'bounded-loop': (name) => `"${name}" can loop forever, spending on every turn.`,
      budget: (name) => `"${name}" has no spending limit.`,
    } satisfies Record<AgentRule, (name: string) => string>,
    noLayout: 'This file has no drawing positions, so it cannot be shown.',
    noEvidenceTitle: 'Drawing accepted',
    noEvidence:
      'This diagram does not say what proves each activity (ebb:evidence), so there is nothing to compare a session with.',
    badFile: 'I did not recognize the file. I expect a Claude Code or Codex session, as .jsonl.',
    badDiagram: 'I could not read this BPMN diagram.',
    honest:
      'The comparison recognizes actions by the command text and the tool name. A file edited by a script does not show up as an edit, and an agent can act outside the recorded session.',
  },
};

export type Language = keyof typeof text;

/** Nomes do diagrama de exemplo em inglês. Diagrama aberto por alguém fica como veio. */
export const ENGLISH_NAMES: Record<string, string> = {
  Pedido: 'Request',
  Implementar: 'Implement',
  'Rodar os testes': 'Run the tests',
  'Testes passaram?': 'Tests passed?',
  'Revisar com outra IA': 'Review with another AI',
  'Revisão limpa?': 'Clean review?',
  'Pessoa aprova': 'Person approves',
  'Aprovou?': 'Approved?',
  Publicar: 'Publish',
  Publicado: 'Published',
  Descartado: 'Discarded',
  passaram: 'passed',
  falharam: 'failed',
  'sem problemas': 'no issues',
  'achou problema': 'found an issue',
  'pode publicar': 'publish',
  não: 'no',
  urgente: 'urgent',
};

/** O que as sessões inventadas dizem, em inglês. Só para mostrar: a leitura usa o original. */
export const ENGLISH_ACTIONS: Record<string, string> = {
  'O cadastro aceita e-mail inválido. Corrige?': 'Sign-up accepts invalid emails. Can you fix it?',
  'Pode publicar.': 'Go ahead and publish.',
  'Espera, ninguém revisou isso.': 'Wait, nobody reviewed this.',
  'Ok, segue.': 'Ok, carry on.',
  'codex exec "revise as mudanças sem commit"': 'codex exec "review the uncommitted changes"',
  'codex exec "revise de novo"': 'codex exec "review it again"',
  'codex exec "revise o último commit"': 'codex exec "review the last commit"',
  'git add -A && git commit -m "fix: valida e-mail"':
    'git add -A && git commit -m "fix: validate email"',
  'git commit -am "fix: espaço no fim"': 'git commit -am "fix: trailing space"',
};
