# Minha Galeria — uploader web

Interface web própria para o GoToHP original ([xob0t/gotohp](https://github.com/xob0t/gotohp)), versão v0.11.0, licença MIT. O instalador tenta compilar o código original sem GUI; se isso não for possível, baixa o executável publicado pelo projeto e verifica SHA-256. Não modifica o mecanismo de upload original. 

## Render existente

- Runtime Node, plano Free, build `npm install`, start `npm start`.
- Mantenha `APP_PASSWORD` configurada. Usuário: `owner`. A tela de login usa cookies de sessão HttpOnly; em produção, configure também `SESSION_SECRET` com um valor aleatório longo, exclusivo do serviço. Sem essa variável, as sessões expiram ao reiniciar o servidor. A opção de manter a sessão conectada dura até sete dias. O acesso HTTP Basic foi substituído pelo login da galeria.
- O CLI precisa de configuração pessoal válida. Em Environment > Secret Files, crie `gotohp.config` com a configuração da conta do GoToHP. O caminho padrão é `/etc/secrets/gotohp.config`; opção `GOTOHP_CONFIG_PATH` permite outro caminho. Não coloque credenciais em código, logs ou GitHub.
- O arquivo é copiado para uma pasta temporária privada durante cada envio. Não são enviados tokens pela interface web.
- A conexão não é validada até um envio real. Configurações ligadas a um dispositivo ou expiradas podem falhar no Linux. O GoToHP é não oficial e armazenamento ilimitado não é garantido.
- Limite de 4 GB por arquivo; uma transferência por vez; prazo de até 90 minutos para cada etapa (recepção e envio ao Google). O limite é do aplicativo, sujeito ao espaço temporário e recursos do Render e aos limites do Google Fotos. O progresso de navegador mede os bytes para o Render; o processamento do GoToHP usa estado indeterminado até o resultado JSON real. O histórico é volátil e os arquivos temporários são removidos ao final. Se o Render reiniciar, resultados podem ficar desconhecidos; confira no Google Fotos antes de reenviar.

## Destino e pesquisa de álbuns

- **Upload normal:** envia à biblioteca sem álbum.
- **Álbum existente:** escolha um álbum cadastrado por nome ou informe o link completo `https://photos.google.com/album/AF1Qip...` (também aceita `/u/N/album/...`) ou o identificador AF1Qip. O nome opcional é usado para pesquisar e cadastrar. Links curtos ou compartilhados não são resolvidos automaticamente.
- **Novo álbum:** crie um álbum com o nome escolhido no primeiro upload confirmado; os próximos arquivos reutilizam o ID retornado pelo GoToHP, evitando criar um álbum por arquivo.
- A pesquisa consulta o catálogo privado no banco configurado por `GALERIA_DATABASE_URL`. Os álbuns cadastrados anteriormente no navegador são migrados ao abrir a página. A pesquisa não consulta todos os álbuns da conta Google. O GoToHP v0.11.0 não oferece essa listagem. Em falha de inclusão, verifique o Google Fotos antes de reenviar.

## Catálogo de álbuns

Execute `albums.sql` no banco PostgreSQL privado e configure `GALERIA_DATABASE_URL` nas variáveis de ambiente do servidor, nunca no GitHub. O catálogo contém nome, identificador e, opcionalmente, o link de compartilhamento da visualização. O navegador mantém uma cópia local de até 200 cadastros para quando o banco estiver indisponível.

## Desenvolvimento

`GOTOHP_SKIP_INSTALL=1 npm install`; defina `GOTOHP_BIN` para um executável compatível e `GOTOHP_CONFIG_PATH` para seu arquivo privado. Execute `npm test` para testes sem acesso ao Google.

## Visualização de álbuns

Abra um álbum na galeria e selecione **Ver fotos e vídeos**. Na primeira vez, salve o link de compartilhamento já existente (`photos.app.goo.gl` ou `photos.google.com/share/...?...key=...`) do mesmo álbum. O link fica no catálogo autenticado, não sendo necessário colá-lo novamente. O visualizador é somente leitura e não altera permissões; quem tiver o link compartilhado pode abrir o álbum. O ID privado de upload continua independente do link de visualização. O visualizador não lê álbuns privados sem link compartilhado e não usa cookies ou credenciais da conta. Consulta a interface web não oficial do Google Fotos, sujeita a mudanças, e usa URLs de mídia diretamente no navegador para não armazenar os arquivos no Render. Vídeos dependem do formato e disponibilidade de reprodução no navegador.


O player de vídeos tem barra de tempo própria, botões de ±10 segundos, tela cheia e escolha de resolução (360p, 720p, 1080p ou original quando fornecidos pelo Google). As versões são tentadas diretamente no navegador; se uma qualidade falhar, o player tenta recuperar a anterior e mantém a posição quando o vídeo permite busca. A resolução exibida vem dos metadados reais do vídeo, e não apenas do nome da opção. Não ocupa espaço no Render.


## Biblioteca da conta

A aba **Fotos** consulta a biblioteca da conta selecionada no GoToHP, inclusive arquivos fora de álbuns, em modo somente leitura e com paginação. Utiliza o protocolo de leitura documentado no código de [GPMC](https://github.com/xob0t/gpmc), commit 94b1b267ca6819da542d4330a7dd216747eb0437 (MIT), e a configuração da conta já existente. Nenhum álbum é compartilhado ou criado, credenciais não são devolvidas pela API e os arquivos originais não são guardados no Render. A visualização de arquivos privados usa miniaturas autenticadas e links de mídia temporários; as versões 360p/720p/1080p continuam disponíveis nos álbuns compartilhados conforme o Google oferecer. Não inclui lixeira, itens arquivados ou pasta trancada. A API de leitura é não oficial e pode mudar.


## Uso de armazenamento

Na aba **Armazenamento**, o aplicativo percorre as páginas da biblioteca em modo somente leitura e soma os campos de tamanho e cobrança disponíveis por item no protocolo GPMC. Nenhuma mídia é baixada para calcular. O resultado indica cobertura, progresso e falhas: tamanhos ausentes não são presumidos; valores parciais são rotulados. A estimativa de cobrança não corresponde ao total oficial do Google One (que engloba Drive, Gmail e outros serviços). A soma inclui itens arquivados acessíveis, mas exclui lixeira e pasta trancada; o cálculo é mantido em memória até a próxima atualização/reinicialização.
