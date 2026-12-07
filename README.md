# Minha Galeria — servidor de upload separado
Este branch é só para o Back4app Containers. O Render continua hospedando a galeria.
Dockerfile na raiz, porta 3000; GET /healthz.
Variáveis de ambiente em tempo de execução:
- `GALLERY_ORIGIN`: origem HTTPS do site principal (padrão https://minha-galeria-node.onrender.com).
- `UPLOAD_BRIDGE_SECRET`: chave aleatória secreta de no mínimo 32 caracteres, igual nos dois servidores. Não colocar no GitHub nem no navegador.
- `GOTOHP_CONFIG`: conteúdo do arquivo GoToHP já configurado, somente no painel de variáveis secretas. Alternativamente, `GOTOHP_CONFIG_PATH` para arquivo secreto montado.
- `MAX_UPLOAD_BYTES` opcional: padrão 1073741824 (1 GiB), até 4294967296, sujeito ao espaço disponível.
O servidor recebe partes de 8 MiB diretamente do navegador, verifica a montagem e encaminha ao Google Fotos. Só um arquivo por vez. O armazenamento temporário é apagado ao concluir, cancelar ou expirar.
O servidor principal precisa emitir um token HMAC de 15 minutos, por meio de uma rota protegida pelo login existente (ver bridge-auth.js); não enviar o segredo para o frontend. A integração do site será ativada depois de testar a URL do Back4app.
Não versionar senhas, credenciais GoToHP, tokens ou strings de conexão.
