use std::{io, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::windows::named_pipe::{ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions},
    time::timeout,
};
use uuid::Uuid;

fn name(id: Uuid) -> String {
    format!(r"\\.\pipe\flowlens-{id}")
}

pub(super) struct Listener {
    name: String,
    token: Uuid,
    server: NamedPipeServer,
}

impl Listener {
    pub fn bind() -> io::Result<(String, Self)> {
        let id = Uuid::new_v4();
        let name = name(id);
        let server = ServerOptions::new()
            .reject_remote_clients(true)
            .first_pipe_instance(true)
            .create(&name)?;
        // Local pipe names are enumerable. Require a separate secret per grant.
        let token = Uuid::new_v4();
        Ok((
            format!("{id}.{token}"),
            Self {
                name,
                token,
                server,
            },
        ))
    }

    pub async fn accept(&mut self) -> io::Result<(NamedPipeServer, ())> {
        loop {
            self.server.connect().await?;
            let next = ServerOptions::new()
                .reject_remote_clients(true)
                .create(&self.name)?;
            let mut stream = std::mem::replace(&mut self.server, next);
            let mut token = [0; 16];
            let auth = timeout(Duration::from_secs(2), stream.read_exact(&mut token)).await;
            if matches!(auth, Ok(Ok(_))) && &token == self.token.as_bytes() {
                return Ok((stream, ()));
            }
        }
    }
}

async fn connect(grant: &str) -> io::Result<NamedPipeClient> {
    let invalid = || io::Error::from(io::ErrorKind::InvalidInput);
    let (id, token) = grant.split_once('.').ok_or_else(invalid)?;
    let id = Uuid::parse_str(id).map_err(|_| invalid())?;
    let token = Uuid::parse_str(token).map_err(|_| invalid())?;
    let mut pipe = ClientOptions::new().open(name(id))?;
    pipe.write_all(token.as_bytes()).await?;
    Ok(pipe)
}

pub fn bridge(grant: &str) -> io::Result<()> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_io()
        .build()?;
    let result = runtime.block_on(async {
        let (mut read, mut write) = tokio::io::split(connect(grant).await?);
        let mut stdin = tokio::io::stdin();
        let mut stdout = tokio::io::stdout();
        tokio::select! {
            result = tokio::io::copy(&mut stdin, &mut write) => result,
            result = tokio::io::copy(&mut read, &mut stdout) => result,
        }
    });
    // Revocation closes the pipe while the client may still be holding stdin open.
    runtime.shutdown_background();
    result.map(|_| ())
}

#[tokio::test]
async fn pipe_name_alone_cannot_authorize_a_connection() {
    let (grant, mut listener) = Listener::bind().unwrap();
    let wrong = format!("{}.{}", grant.split_once('.').unwrap().0, Uuid::nil());
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        stream.read_u8().await.unwrap()
    });
    timeout(Duration::from_secs(5), async {
        let mut denied = connect(&wrong).await.unwrap();
        assert!(denied.read_u8().await.is_err());
        let mut client = connect(&grant).await.unwrap();
        client.write_u8(42).await.unwrap();
        assert_eq!(server.await.unwrap(), 42);
        assert!(client.read_u8().await.is_err());
        assert!(connect(&grant).await.is_err());
    })
    .await
    .unwrap();
}
