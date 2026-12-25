//! One line, or one paste, from the person at the keyboard. The terminal's own
//! line mode stops at about 1,000 bytes on macOS and splits a pasted text into
//! separate questions. A Windows console keeps its own line editing, and the
//! lines that arrive together become one question. Pipes keep reading lines.
use crate::Result;
use std::io::{self, Write};

pub const NOT_UTF8: &str = "입력을 읽지 못했습니다. UTF-8 텍스트인지 확인하세요.";

// None is the end of input, such as Ctrl+D. An empty line is not.
pub fn ask(label: &str) -> Result<Option<String>> {
    #[cfg(unix)]
    if let Some(answer) = unix::ask(label) {
        return answer;
    }
    let _ = write!(io::stderr(), "{label}").and_then(|_| io::stderr().flush());
    let mut text = String::new();
    let size = read_line(&mut text)?;
    #[cfg(windows)]
    while size > 0 && windows::more() && read_line(&mut text)? > 0 {}
    Ok((size > 0).then(|| text.trim().replace("\r\n", "\n")))
}
fn read_line(text: &mut String) -> Result<usize> {
    io::stdin().read_line(text).map_err(|error| {
        match error.kind() {
            io::ErrorKind::InvalidData => NOT_UTF8,
            _ => "입력을 읽지 못했습니다.",
        }
        .into()
    })
}

#[cfg(windows)]
mod windows {
    use std::{
        io,
        os::windows::io::AsRawHandle,
        thread,
        time::{Duration, Instant},
    };
    use windows_sys::Win32::System::Console::{INPUT_RECORD, KEY_EVENT, PeekConsoleInputW};

    // Whether more text follows the line that was just read. A person cannot
    // type the next line this fast, but a terminal may deliver a paste in parts.
    pub fn more() -> bool {
        let deadline = Instant::now() + Duration::from_millis(80);
        loop {
            let mut events = [INPUT_RECORD::default(); 128];
            let mut count = 0;
            let read = unsafe {
                PeekConsoleInputW(
                    io::stdin().as_raw_handle(),
                    events.as_mut_ptr(),
                    events.len() as u32,
                    &mut count,
                )
            };
            // Not a console, such as a pipe.
            if read == 0 {
                return false;
            }
            let typed = events[..count as usize].iter().any(|event| {
                u32::from(event.EventType) == KEY_EVENT && {
                    let key = unsafe { event.Event.KeyEvent };
                    // The line feed belongs to the line end that was just read.
                    key.bKeyDown != 0 && !matches!(unsafe { key.uChar.UnicodeChar }, 0 | 0x0a)
                }
            });
            if typed {
                return true;
            }
            if Instant::now() >= deadline {
                return false;
            }
            thread::sleep(Duration::from_millis(10));
        }
    }
}

#[cfg(unix)]
mod unix {
    use super::NOT_UTF8;
    use crate::Result;
    use std::{
        collections::VecDeque,
        io::{self, IsTerminal, Write},
        mem::MaybeUninit,
        sync::Mutex,
    };

    // Text that arrived together with an earlier line.
    static WAITING: Mutex<VecDeque<u8>> = Mutex::new(VecDeque::new());

    struct Raw(libc::termios);
    impl Raw {
        fn enter() -> Option<Self> {
            let mut saved = MaybeUninit::uninit();
            if unsafe { libc::tcgetattr(0, saved.as_mut_ptr()) } != 0 {
                return None;
            }
            let saved: libc::termios = unsafe { saved.assume_init() };
            let mut raw = saved;
            raw.c_lflag &= !(libc::ICANON | libc::ECHO | libc::IEXTEN | libc::ISIG);
            raw.c_iflag &= !(libc::ICRNL | libc::INLCR | libc::IGNCR);
            raw.c_cc[libc::VMIN] = 1;
            raw.c_cc[libc::VTIME] = 0;
            if unsafe { libc::tcsetattr(0, libc::TCSANOW, &raw) } != 0 {
                return None;
            }
            // Mark where a paste begins and ends.
            show("\x1b[?2004h");
            Some(Self(saved))
        }
    }
    impl Drop for Raw {
        fn drop(&mut self) {
            show("\x1b[?2004l");
            unsafe { libc::tcsetattr(0, libc::TCSANOW, &self.0) };
        }
    }

    fn show(text: &str) {
        let mut out = io::stderr().lock();
        let _ = out.write_all(text.as_bytes()).and_then(|_| out.flush());
    }

    fn ready(milliseconds: i32) -> bool {
        let mut poll = libc::pollfd {
            fd: 0,
            events: libc::POLLIN,
            revents: 0,
        };
        unsafe { libc::poll(&mut poll, 1, milliseconds) > 0 }
    }

    // None is the end of input. A lone key press has nothing after it.
    fn next(waiting: &mut VecDeque<u8>, wait: Option<i32>) -> io::Result<Option<u8>> {
        while waiting.is_empty() {
            if wait.is_some_and(|limit| !ready(limit)) {
                return Ok(None);
            }
            let mut bytes = [0u8; 4096];
            let size = unsafe { libc::read(0, bytes.as_mut_ptr().cast(), bytes.len()) };
            match size {
                0 => return Ok(None),
                1.. => waiting.extend(&bytes[..size as usize]),
                _ => {
                    let error = io::Error::last_os_error();
                    if error.kind() != io::ErrorKind::Interrupted {
                        return Err(error);
                    }
                }
            }
        }
        Ok(waiting.pop_front())
    }

    // The parameters and final letter of a key such as "\x1b[A" or "\x1b[200~".
    fn sequence(waiting: &mut VecDeque<u8>) -> io::Result<Vec<u8>> {
        const PAUSE: Option<i32> = Some(50);
        let mut keys = Vec::new();
        match next(waiting, PAUSE)? {
            Some(b'[') => {
                while let Some(byte) = next(waiting, PAUSE)? {
                    keys.push(byte);
                    if (0x40..=0x7e).contains(&byte) || keys.len() > 32 {
                        break;
                    }
                }
            }
            Some(b'O') => {
                next(waiting, PAUSE)?;
            }
            _ => {}
        }
        Ok(keys)
    }

    fn width(c: char) -> usize {
        match c as u32 {
            0..0x20 | 0x7f => 0,
            // Combining marks and the later letters of a decomposed syllable.
            0x300..=0x36f | 0x1160..=0x11ff | 0x200b..=0x200f | 0xfe00..=0xfe0f => 0,
            0x1100..=0x115f
            | 0x2e80..=0xa4cf
            | 0xac00..=0xd7a3
            | 0xf900..=0xfaff
            | 0xfe30..=0xfe6f
            | 0xff00..=0xff60
            | 0xffe0..=0xffe6
            | 0x1f300..=0x1faff
            | 0x20000..=0x3fffd => 2,
            _ => 1,
        }
    }
    // The row on which this text ends, counted from where it starts.
    fn rows(text: &str, columns: usize) -> usize {
        let (mut row, mut column) = (0, 0);
        for c in text.chars() {
            let size = match c {
                '\n' => {
                    row += 1;
                    column = 0;
                    continue;
                }
                '\t' => 8 - column % 8,
                c => width(c),
            };
            if column + size > columns {
                row += 1;
                column = 0;
            }
            column += size;
        }
        row
    }
    fn columns() -> usize {
        let mut size = MaybeUninit::<libc::winsize>::zeroed();
        let size = unsafe {
            libc::ioctl(2, libc::TIOCGWINSZ as _, size.as_mut_ptr());
            size.assume_init()
        };
        match size.ws_col {
            0 => 80,
            n => n.into(),
        }
    }

    struct Line<'a> {
        label: &'a str,
        bytes: Vec<u8>,
        // The part of `bytes` that is already on the screen.
        shown: usize,
    }
    impl Line<'_> {
        fn text(&self) -> String {
            String::from_utf8_lossy(&self.bytes[..self.shown])
                .chars()
                .filter(|c| matches!(c, '\n' | '\t') || !c.is_control())
                .collect()
        }
        // Show each character once all of its bytes have arrived.
        fn flush(&mut self) {
            let before = self.text().len();
            loop {
                match std::str::from_utf8(&self.bytes[self.shown..]) {
                    Ok(_) => self.shown = self.bytes.len(),
                    Err(error) => {
                        self.shown += error.valid_up_to();
                        if let Some(bad) = error.error_len() {
                            self.shown += bad;
                            continue;
                        }
                    }
                }
                break;
            }
            show(&self.text()[before..].replace('\n', "\r\n"));
        }
        fn redraw(&mut self, edit: impl FnOnce(&mut Vec<u8>)) {
            let up = rows(&format!("{}{}", self.label, self.text()), columns());
            edit(&mut self.bytes);
            self.shown = self.bytes.len();
            if up > 0 {
                show(&format!("\x1b[{up}A"));
            }
            let text = self.text().replace('\n', "\r\n");
            show(&format!("\r\x1b[J{}{text}", self.label));
        }
    }

    // The outer None means that this is not a terminal we can take over.
    pub fn ask(label: &str) -> Option<Result<Option<String>>> {
        let plain = std::env::var("TERM").map_or(true, |term| term.is_empty() || term == "dumb");
        if plain || !io::stdin().is_terminal() || !io::stderr().is_terminal() {
            return None;
        }
        let mut raw = Some(Raw::enter()?);
        show(label);
        let mut waiting = WAITING.lock().unwrap_or_else(|e| e.into_inner());
        let mut line = Line {
            label,
            bytes: Vec::new(),
            shown: 0,
        };
        let mut pasting = false;
        let answer =
            loop {
                let byte = match next(&mut waiting, None) {
                    Ok(Some(byte)) => byte,
                    Ok(None) if line.bytes.is_empty() => break Ok(None),
                    Ok(None) => break Ok(Some(())),
                    Err(_) => break Err("입력을 읽지 못했습니다.".to_owned()),
                };
                match byte {
                    0x1b => match sequence(&mut waiting) {
                        Ok(keys) => match keys.as_slice() {
                            b"200~" => pasting = true,
                            b"201~" => pasting = false,
                            _ => {}
                        },
                        Err(_) => break Err("입력을 읽지 못했습니다.".to_owned()),
                    },
                    b'\r' | b'\n' if pasting => {
                        // Windows line ends arrive as a pair.
                        if byte == b'\r' && waiting.front() == Some(&b'\n') {
                            waiting.pop_front();
                        }
                        line.bytes.push(b'\n');
                    }
                    b'\r' | b'\n' => break Ok(Some(())),
                    _ if pasting => line.bytes.push(byte),
                    // Ctrl+C and Ctrl+Z act on Vibdle as they always do.
                    3 | 26 => {
                        drop(raw.take());
                        show("\r\n");
                        unsafe {
                            libc::raise(if byte == 3 {
                                libc::SIGINT
                            } else {
                                libc::SIGTSTP
                            })
                        };
                        raw = Raw::enter();
                        if raw.is_none() {
                            break Ok(None);
                        }
                        show(label);
                        show(&line.text().replace('\n', "\r\n"));
                    }
                    4 if line.bytes.is_empty() => break Ok(None),
                    8 | 0x7f => {
                        if !line.bytes.is_empty() {
                            line.redraw(|bytes| {
                                while bytes.pop().is_some_and(|byte| byte & 0xc0 == 0x80) {}
                            });
                        }
                    }
                    0x15 => line.redraw(Vec::clear),
                    0x17 => line.redraw(|bytes| {
                        let text = String::from_utf8_lossy(bytes).into_owned();
                        let kept = text
                            .trim_end()
                            .rfind(char::is_whitespace)
                            .map_or(0, |at| at + 1);
                        // Kept text ends on a character boundary of valid input.
                        bytes.truncate(kept);
                    }),
                    b'\t' | 0x20.. => line.bytes.push(byte),
                    _ => {}
                }
                if waiting.is_empty() || waiting.front() == Some(&0x1b) {
                    line.flush();
                }
            };
        line.flush();
        show("\r\n");
        drop(raw);
        Some(answer.and_then(|found| {
            let Some(()) = found else { return Ok(None) };
            String::from_utf8(line.bytes)
                .map(|text| Some(text.trim().to_owned()))
                .map_err(|_| NOT_UTF8.into())
        }))
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        #[test]
        fn wide_letters_and_line_breaks_are_counted_in_rows() {
            assert_eq!(rows("", 10), 0);
            assert_eq!(rows("0123456789", 10), 0);
            assert_eq!(rows("01234567890", 10), 1);
            // A wide letter that does not fit moves to the next row whole.
            assert_eq!(rows("가나다라마", 10), 0);
            assert_eq!(rows("a가나다라마", 10), 1);
            assert_eq!(rows("가\n나\n", 10), 2);
            assert_eq!(rows("\u{1112}\u{116c}\u{110b}\u{1174}", 4), 0);
        }
    }
}
