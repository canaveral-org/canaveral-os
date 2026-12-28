//! The encrypted link between the operator's CLI and a machine that started
//! from the install medium: TLS 1.3 in which each side shows one Ed25519 key
//! that the other side already knows. There are no names, certificates or
//! authorities, and nobody else gets past the handshake.
//!
//! Each message is one line of JSON.
use crate::keys::{from_hex, private_der, public_der};
use rustls::{
    client::{
        danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
        AlwaysResolvesClientRawPublicKeys,
    },
    crypto::{ring as provider, verify_tls13_signature_with_raw_key, CryptoProvider},
    pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName, SubjectPublicKeyInfoDer, UnixTime},
    server::{
        danger::{ClientCertVerified, ClientCertVerifier},
        AlwaysResolvesServerRawPublicKeys,
    },
    sign::CertifiedKey,
    ClientConfig, DigitallySignedStruct, DistinguishedName, Error, ServerConfig, SignatureScheme,
};
use serde::{de::DeserializeOwned, Serialize};
use std::{
    io::{self, BufRead, BufReader, Read, Write},
    net::TcpStream,
    sync::Arc,
    time::{Duration, Instant},
};

pub const PORT: u16 = 7391;
const PROTOCOL: &[u8] = b"canaveral-setup/1";
/// A join code with many control nodes is about 170 KB.
const LONGEST_MESSAGE: u64 = 512 * 1024;
/// How long the machine waits for the operator, once it knows them.
const PATIENCE: Duration = Duration::from_secs(60);

#[derive(Debug)]
struct OnlyKey {
    key: Vec<u8>,
    provider: Arc<CryptoProvider>,
}

impl OnlyKey {
    fn check(&self, shown: &CertificateDer<'_>) -> Result<(), Error> {
        if shown.as_ref() == self.key {
            Ok(())
        } else {
            Err(Error::General("this is not the expected key".into()))
        }
    }

    fn signature(
        &self,
        message: &[u8],
        shown: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        verify_tls13_signature_with_raw_key(
            message,
            &SubjectPublicKeyInfoDer::from(shown.as_ref()),
            signature,
            &self.provider.signature_verification_algorithms,
        )
    }
}

fn no_tls12() -> Error {
    Error::General("only TLS 1.3 is used".into())
}

impl ServerCertVerifier for OnlyKey {
    fn verify_server_cert(
        &self,
        shown: &CertificateDer<'_>,
        _: &[CertificateDer<'_>],
        _: &ServerName<'_>,
        _: &[u8],
        _: UnixTime,
    ) -> Result<ServerCertVerified, Error> {
        self.check(shown).map(|()| ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        _: &[u8],
        _: &CertificateDer<'_>,
        _: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        Err(no_tls12())
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        shown: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        self.signature(message, shown, signature)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        vec![SignatureScheme::ED25519]
    }

    fn requires_raw_public_keys(&self) -> bool {
        true
    }
}

impl ClientCertVerifier for OnlyKey {
    fn root_hint_subjects(&self) -> &[DistinguishedName] {
        &[]
    }

    fn verify_client_cert(
        &self,
        shown: &CertificateDer<'_>,
        _: &[CertificateDer<'_>],
        _: UnixTime,
    ) -> Result<ClientCertVerified, Error> {
        self.check(shown).map(|()| ClientCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        _: &[u8],
        _: &CertificateDer<'_>,
        _: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        Err(no_tls12())
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        shown: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        self.signature(message, shown, signature)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        vec![SignatureScheme::ED25519]
    }

    fn requires_raw_public_keys(&self) -> bool {
        true
    }
}

struct Keys {
    provider: Arc<CryptoProvider>,
    own: Arc<CertifiedKey>,
    other: Arc<OnlyKey>,
}

fn keys(own: &str, other: &str) -> Result<Keys, String> {
    // Deprecated because a recording could be read by a later quantum computer.
    // A join code works once and expires, so it is worthless by then. A recovery
    // key is not, for somebody who then also has the disk.
    #[allow(deprecated)]
    let provider = Arc::new(provider::default_provider());
    let bad = "a key of the install medium is damaged";
    let seed = from_hex(own).ok_or(bad)?;
    let signing = provider::sign::any_eddsa_type(&PrivatePkcs8KeyDer::from(private_der(&seed))).map_err(|_| bad)?;
    let public = signing.public_key().ok_or(bad)?.to_vec();
    Ok(Keys {
        own: Arc::new(CertifiedKey::new(vec![CertificateDer::from(public)], signing)),
        other: Arc::new(OnlyKey { key: public_der(&from_hex(other).ok_or(bad)?), provider: provider.clone() }),
        provider,
    })
}

/// The public half, as hexadecimal text, of a private key.
pub fn public_of(private: &str) -> Result<String, String> {
    let bad = "a key of the install medium is damaged";
    let key = PrivateKeyDer::from(PrivatePkcs8KeyDer::from(private_der(&from_hex(private).ok_or(bad)?)));
    let signing = provider::sign::any_supported_type(&key).map_err(|_| bad)?;
    Ok(crate::keys::hex(&signing.public_key().ok_or(bad)?[12..]))
}

/// The side of the machine. `own` is a private key and `other` a public one.
pub fn server(own: &str, other: &str) -> Result<Arc<ServerConfig>, String> {
    let keys = keys(own, other)?;
    let mut config = ServerConfig::builder_with_provider(keys.provider)
        .with_protocol_versions(&[&rustls::version::TLS13])
        .map_err(|error| error.to_string())?
        .with_client_cert_verifier(keys.other)
        .with_cert_resolver(Arc::new(AlwaysResolvesServerRawPublicKeys::new(keys.own)));
    config.alpn_protocols = vec![PROTOCOL.to_vec()];
    config.send_tls13_tickets = 0;
    config.max_early_data_size = 0;
    Ok(Arc::new(config))
}

/// The side of the CLI. The lab uses this one, and the CLI has its own copy.
pub fn client(own: &str, other: &str) -> Result<Arc<ClientConfig>, String> {
    let keys = keys(own, other)?;
    let mut config = ClientConfig::builder_with_provider(keys.provider)
        .with_protocol_versions(&[&rustls::version::TLS13])
        .map_err(|error| error.to_string())?
        .dangerous()
        .with_custom_certificate_verifier(keys.other)
        .with_client_cert_resolver(Arc::new(AlwaysResolvesClientRawPublicKeys::new(keys.own)));
    config.alpn_protocols = vec![PROTOCOL.to_vec()];
    config.enable_sni = false;
    Ok(Arc::new(config))
}

pub struct Link<S: Read + Write>(BufReader<S>);

pub type ServerLink = Link<rustls::StreamOwned<rustls::ServerConnection, TcpStream>>;
pub type ClientLink = Link<rustls::StreamOwned<rustls::ClientConnection, TcpStream>>;

/// A stream for something that has to be over at a certain moment, also when the
/// other side sends one byte at a time.
struct Until<'a>(&'a TcpStream, Instant);

impl Until<'_> {
    fn left(&self) -> io::Result<Option<Duration>> {
        match self.1.saturating_duration_since(Instant::now()) {
            Duration::ZERO => Err(io::ErrorKind::TimedOut.into()),
            left => Ok(Some(left)),
        }
    }
}

impl Read for Until<'_> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        self.0.set_read_timeout(self.left()?)?;
        self.0.read(buffer)
    }
}

impl Write for Until<'_> {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        self.0.set_write_timeout(self.left()?)?;
        self.0.write(buffer)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.0.flush()
    }
}

fn finish<D>(connection: &mut rustls::ConnectionCommon<D>, stream: &mut (impl Read + Write)) -> io::Result<()> {
    while connection.is_handshaking() {
        connection.complete_io(stream)?;
    }
    if connection.alpn_protocol() != Some(PROTOCOL) {
        return Err(io::Error::other("the other side speaks another protocol"));
    }
    Ok(())
}

/// Gives the other side `limit` to show that it is the operator.
pub fn accept(config: Arc<ServerConfig>, stream: TcpStream, limit: Duration) -> io::Result<ServerLink> {
    let mut connection = rustls::ServerConnection::new(config).map_err(io::Error::other)?;
    stream.set_nodelay(true)?;
    finish(&mut connection, &mut Until(&stream, Instant::now() + limit))?;
    stream.set_read_timeout(Some(PATIENCE))?;
    stream.set_write_timeout(Some(PATIENCE))?;
    Ok(Link(BufReader::new(rustls::StreamOwned::new(connection, stream))))
}

pub fn connect(config: Arc<ClientConfig>, mut stream: TcpStream) -> io::Result<ClientLink> {
    let name = ServerName::try_from("canaveral-setup").expect("a valid name");
    let mut connection = rustls::ClientConnection::new(config, name).map_err(io::Error::other)?;
    finish(&mut connection, &mut stream)?;
    Ok(Link(BufReader::new(rustls::StreamOwned::new(connection, stream))))
}

impl<S: Read + Write> Link<S> {
    /// The next message, or nothing when the other side hung up.
    pub fn receive<T: DeserializeOwned>(&mut self) -> io::Result<Option<T>> {
        let mut line = Vec::new();
        (&mut self.0).take(LONGEST_MESSAGE).read_until(b'\n', &mut line)?;
        if line.is_empty() {
            return Ok(None);
        }
        if line.pop() != Some(b'\n') {
            return Err(io::Error::other("a message was cut off or too long"));
        }
        serde_json::from_slice(&line)
            .map(Some)
            // The text of the error could hold a part of a join code.
            .map_err(|_| io::Error::other("a message could not be understood"))
    }

    pub fn send(&mut self, message: &impl Serialize) -> io::Result<()> {
        let mut line = serde_json::to_vec(message)?;
        line.push(b'\n');
        self.0.get_mut().write_all(&line)?;
        self.0.get_mut().flush()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keys::{hex, random};
    use std::net::TcpListener;

    fn pair() -> (String, String) {
        let private = hex(&random::<32>());
        let public = public_of(&private).unwrap();
        (private, public)
    }

    /// Connects a CLI to a machine and returns what each side ended with.
    fn talk(machine: (&str, &str), operator: (&str, &str)) -> (io::Result<Option<String>>, io::Result<Option<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let config = server(machine.0, machine.1).unwrap();
        let there = std::thread::spawn(move || {
            let mut link = accept(config, listener.accept().unwrap().0, PATIENCE)?;
            let question = link.receive::<String>()?;
            link.send(&"answer")?;
            Ok(question)
        });
        let here = (|| {
            let mut link = connect(client(operator.0, operator.1).unwrap(), TcpStream::connect(address)?)?;
            link.send(&"question")?;
            link.receive::<String>()
        })();
        (there.join().unwrap(), here)
    }

    #[test]
    fn only_the_operator_and_the_medium_that_know_each_other_can_talk() {
        let (medium, medium_public) = pair();
        let (operator, operator_public) = pair();
        let (stranger, stranger_public) = pair();

        let (question, answer) = talk((&medium, &operator_public), (&operator, &medium_public));
        assert_eq!(question.unwrap().as_deref(), Some("question"));
        assert_eq!(answer.unwrap().as_deref(), Some("answer"));

        // Somebody else on the network, also one who knows the medium's key.
        let (question, answer) = talk((&medium, &operator_public), (&stranger, &medium_public));
        assert!(question.is_err());
        assert!(!matches!(answer, Ok(Some(_))));

        // A machine that did not start from this medium gets no question.
        let (question, answer) = talk((&stranger, &operator_public), (&operator, &medium_public));
        assert!(question.is_err());
        assert!(answer.is_err());
        let (question, _) = talk((&medium, &operator_public), (&operator, &stranger_public));
        assert!(question.is_err());
    }

    #[test]
    fn somebody_who_sends_one_byte_at_a_time_gets_no_extra_time() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut slow = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let config = server(&pair().0, &pair().1).unwrap();
        let there = std::thread::spawn(move || {
            let start = Instant::now();
            let end = accept(config, listener.accept().unwrap().0, Duration::from_millis(500));
            (end.err().map(|error| error.kind()), start.elapsed())
        });
        // The start of a TLS message of 16 KB.
        let mut message = vec![0; 200];
        message[..5].copy_from_slice(&[22, 3, 1, 64, 0]);
        message[5] = 1;
        for byte in message {
            if there.is_finished() || slow.write_all(&[byte]).is_err() {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let (error, time) = there.join().unwrap();
        assert!(matches!(error, Some(io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock)), "{error:?}");
        assert!(time < Duration::from_secs(5), "{time:?}");
    }

    #[test]
    fn a_message_that_never_ends_is_refused() {
        struct Endless;
        impl Read for Endless {
            fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
                buffer.fill(b'x');
                Ok(buffer.len())
            }
        }
        impl Write for Endless {
            fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
                Ok(buffer.len())
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }
        assert!(Link(BufReader::new(Endless)).receive::<String>().is_err());
    }
}
