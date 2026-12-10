use std::{
    io::{BufRead, BufReader, Write},
    net::IpAddr,
    path::Path,
    process::{Child, ChildStdout, Command, Stdio},
    sync::mpsc::{self, Receiver},
    time::Duration,
};

pub(crate) struct Fixture {
    child: Child,
    lines: Receiver<String>,
}

impl Fixture {
    pub(crate) fn start(exe: &Path, ip: IpAddr, local_port: Option<u16>) -> Self {
        let mut command = Command::new(exe);
        command.arg(ip.to_string());
        if let Some(port) = local_port {
            command.arg(port.to_string());
        }
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("start test socket client");
        let out: ChildStdout = child.stdout.take().unwrap();
        let (tx, lines) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(out).lines().map_while(Result::ok) {
                if tx.send(line).is_err() {
                    break;
                }
            }
        });
        Self { child, lines }
    }
    pub(crate) fn check(&mut self, cmd: &str, expected: &str, reason: &str) {
        let input = self.child.stdin.as_mut().unwrap();
        writeln!(input, "{cmd}").unwrap();
        input.flush().unwrap();
        assert_eq!(
            self.lines
                .recv_timeout(Duration::from_secs(15))
                .expect("fixture response"),
            expected,
            "{reason}"
        );
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
