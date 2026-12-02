use serde::Deserialize;
use tauri::{Runtime, WebviewWindow};

#[tauri::command]
pub fn reading_fullscreen<R: Runtime>(
    window: WebviewWindow<R>,
    fullscreen: bool,
) -> Result<bool, String> {
    let previous = window.is_fullscreen().map_err(|e| e.to_string())?;
    if previous != fullscreen {
        window
            .set_fullscreen(fullscreen)
            .map_err(|e| e.to_string())?;
    }
    Ok(previous)
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum Speech {
    Speak {
        text: String,
        rate: i32,
        chinese: bool,
    },
    Done,
    Stop,
}

// 使用同步 Tauri 命令，让创建、调用和释放 SAPI 对象都在窗口主线程完成。
#[tauri::command]
pub fn reading_speech<R: Runtime>(
    window: WebviewWindow<R>,
    request: Speech,
) -> Result<bool, String> {
    #[cfg(windows)]
    return native::run(window.label(), request).map_err(|e| format!("系统朗读失败：{e}"));
    #[cfg(not(windows))]
    {
        let _ = (window, request);
        Err("系统朗读接口不可用".into())
    }
}

pub fn close(label: &str) {
    #[cfg(windows)]
    let _ = native::run(label, Speech::Stop);
    #[cfg(not(windows))]
    let _ = label;
}

#[cfg(windows)]
mod native {
    use std::{cell::RefCell, collections::HashMap};

    use windows::Win32::{
        Foundation::VARIANT_TRUE,
        Media::Speech::{
            ISpeechObjectToken, ISpeechVoice, SVSFIsNotXML, SVSFPurgeBeforeSpeak, SVSFlagsAsync,
            SpVoice, SpeechVoiceSpeakFlags,
        },
        System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER},
    };
    use windows_core::{Result, BSTR};

    use super::Speech;

    const SPEAK_TEXT: SpeechVoiceSpeakFlags =
        SpeechVoiceSpeakFlags(SVSFlagsAsync.0 | SVSFIsNotXML.0 | SVSFPurgeBeforeSpeak.0);

    struct Voice {
        engine: ISpeechVoice,
        default: ISpeechObjectToken,
        chinese: Option<bool>,
    }

    impl Voice {
        fn new() -> Result<Self> {
            // WebView2 的窗口线程已初始化 COM。SAPI 只使用本机已安装的声音。
            let engine: ISpeechVoice =
                unsafe { CoCreateInstance(&SpVoice, None, CLSCTX_INPROC_SERVER)? };
            let default = unsafe { engine.Voice()? };
            Ok(Self {
                engine,
                default,
                chinese: None,
            })
        }

        fn speak(&mut self, text: &str, rate: i32, chinese: bool) -> Result<()> {
            unsafe {
                if self.chinese != Some(chinese) {
                    let languages = if chinese {
                        ["804", "404", "c04", "1004", "1404"]
                    } else {
                        ["409", "809", "c09", "1009", "1409"]
                    };
                    let mut token = self.default.clone();
                    for language in languages {
                        let voices = self
                            .engine
                            .GetVoices(&BSTR::from(format!("Language={language}")), &BSTR::new())?;
                        if voices.Count()? > 0 {
                            token = voices.Item(0)?;
                            break;
                        }
                    }
                    self.engine.putref_Voice(&token)?;
                    self.chinese = Some(chinese);
                }
                self.engine.SetRate(rate.clamp(-10, 10))?;
                self.engine.Speak(&BSTR::from(text), SPEAK_TEXT)?;
            }
            Ok(())
        }
    }

    thread_local! {
        static VOICES: RefCell<HashMap<String, Voice>> = RefCell::new(HashMap::new());
    }

    pub(super) fn run(label: &str, request: Speech) -> Result<bool> {
        VOICES.with_borrow_mut(|voices| match request {
            Speech::Speak {
                text,
                rate,
                chinese,
            } => {
                if !voices.contains_key(label) {
                    voices.insert(label.into(), Voice::new()?);
                }
                voices.get_mut(label).unwrap().speak(&text, rate, chinese)?;
                Ok(false)
            }
            Speech::Done => match voices.get(label) {
                Some(voice) => unsafe { Ok(voice.engine.WaitUntilDone(0)? == VARIANT_TRUE) },
                None => Ok(true),
            },
            Speech::Stop => {
                if let Some(voice) = voices.remove(label) {
                    unsafe {
                        voice.engine.Speak(&BSTR::new(), SPEAK_TEXT)?;
                    }
                }
                Ok(true)
            }
        })
    }
}
