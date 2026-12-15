use serde_json::{json, Value};
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

pub struct IpcHarness {
    pub child: Child,
    pub stdin: ChildStdin,
    pub rx: mpsc::Receiver<Value>,
}

impl IpcHarness {
    pub fn spawn(config_dir: &PathBuf) -> Self {
        let bin = env!("CARGO_BIN_EXE_archipelago-macropad");
        let mut child = Command::new(bin)
            .env("ARCHIPELAGO_MACROPAD_CONFIG_DIR", config_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn archipelago-macropad binary");

        let stdin = child.stdin.take().expect("stdin");
        let mut stdout: ChildStdout = child.stdout.take().expect("stdout");
        let (tx, rx) = mpsc::channel();

        std::thread::spawn(move || {
            let mut len_buf = [0u8; 4];
            while stdout.read_exact(&mut len_buf).is_ok() {
                let len = u32::from_be_bytes(len_buf) as usize;
                let mut body = vec![0u8; len];
                if stdout.read_exact(&mut body).is_err() {
                    break;
                }
                if let Ok(val) = serde_json::from_slice::<Value>(&body) {
                    if tx.send(val).is_err() {
                        break;
                    }
                }
            }
        });

        Self { child, stdin, rx }
    }

    pub fn send(&mut self, msg: &Value) {
        let bytes = serde_json::to_vec(msg).expect("serialize IPC frame");
        let len = (bytes.len() as u32).to_be_bytes();
        let mut frame = Vec::with_capacity(4 + bytes.len());
        frame.extend_from_slice(&len);
        frame.extend_from_slice(&bytes);
        self.stdin.write_all(&frame).expect("write frame");
        self.stdin.flush().expect("flush");
    }

    pub fn send_event(&mut self, method: &str, payload: Value) {
        self.send(&json!({
            "kind": "event",
            "method": method,
            "payload": payload,
        }));
    }

    pub fn recv_until<F>(&mut self, timeout: Duration, mut pred: F) -> Value
    where
        F: FnMut(&Value) -> bool,
    {
        let deadline = Instant::now() + timeout;
        let mut seen = Vec::new();
        loop {
            let now = Instant::now();
            if now >= deadline {
                let _ = self.child.kill();
                let _ = self.child.wait();
                panic!("Timed out waiting for expected IPC frame; seen methods={seen:?}");
            }
            let remaining = deadline - now;
            match self.rx.recv_timeout(remaining) {
                Ok(frame) => {
                    let method = frame.get("method").and_then(Value::as_str).unwrap_or("?");
                    seen.push(method.to_string());
                    if seen.len() > 8 {
                        seen.remove(0);
                    }
                    assert_ne!(
                        method,
                        "set_dock_widget",
                        "MacroPad must never emit set_dock_widget"
                    );
                    if pred(&frame) {
                        return frame;
                    }
                }
                Err(err) => {
                    let _ = self.child.kill();
                    let _ = self.child.wait();
                    let mut stderr_str = String::new();
                    if let Some(mut se) = self.child.stderr.take() {
                        let _ = se.read_to_string(&mut stderr_str);
                    }
                    panic!("IPC recv failed ({err:?}); seen={seen:?}; child stderr:\n{stderr_str}");
                }
            }
        }
    }

    pub fn terminate(mut self) -> i32 {
        self.send(&json!({ "kind": "terminate" }));
        let status = self.child.wait().expect("wait child");
        status.code().unwrap_or(-1)
    }
}

impl Drop for IpcHarness {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[allow(dead_code)]
pub fn contains_node_type(node: &Value, target: &str) -> bool {
    if node.get("type").and_then(Value::as_str) == Some(target) {
        return true;
    }
    for key in ["children", "destination_nodes"] {
        if let Some(arr) = node.get(key).and_then(Value::as_array) {
            if arr.iter().any(|c| contains_node_type(c, target)) {
                return true;
            }
        }
    }
    false
}
