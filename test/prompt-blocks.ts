// What the room's Claude wrote for the ask-cc<version>-* captures (herdr 0.8.2, `pane read --format ansi`).
export const LONG = {
  header: 'Verificação',
  multiSelect: false,
  question: 'O verificador não consegue rodar o app Android logado neste ambiente (disco quase cheio e o CI não publica APK). Como você quer que ele prove as telas que precisam de login antes de eu abrir o PR?',
  options: [
    { label: 'Só testes unitários', description: 'O verificador roda lint, build e os testes unitários do que mudou. Claim que precisa de dados logados vira BLOCKED, como o client-web faz com regra do backend.' },
    { label: 'Android + serv-core local', description: 'Sobe Mongo/Postgres/Redis + serv-core bootRun com o usuário seed e aponta o app para 10.0.2.2:8080. Pesado (mais ~2 builds Java, imagens Docker), e o usuário não tem fazenda: prova pouco além do login.' },
    { label: 'Conta de teste no staging', description: 'Você cria/indica uma conta de QA do staging (não de pessoa) e onde guardar a credencial para o verificador. Cobre as telas logadas com dados reais de staging.' },
    { label: 'Pausar até resolver disco/CI', description: 'Primeiro liberar disco e/ou adicionar um job que publique o APK debug no pr-checks, depois retomo.' },
  ],
};
export const SHORT = {
  header: 'Cor',
  multiSelect: false,
  question: 'Qual cor você prefere?',
  options: [
    { label: 'Vermelho', description: 'Cor quente.' },
    { label: 'Verde', description: 'Cor calma.' },
  ],
};
export const PARA = { ...SHORT, question: 'O disco está cheio.\n\nQual cor você prefere para o alerta?' };
