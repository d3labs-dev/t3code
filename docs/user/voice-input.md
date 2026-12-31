# Voice input

Press the microphone or `mod+shift+d` on web or desktop. **Stop** lets you review the draft. **Send** finishes and submits immediately. Escape discards. Browser recording needs HTTPS or localhost. Use desktop for remote HTTP hosts.

## Choose where audio goes

Open **Settings → Voice → Transcribe with** (**Transcribe on** on mobile).

- **On device**. Mobile defaults to local recognition on iOS 26+ or Android 12+ with compatible Google speech services. Keep Android open. macOS 26+ desktop also offers Apple Speech.
- **Connected environment**. Select the machine and download a model there. The host discards audio after transcription and won't silently switch hosts. M4A needs FFmpeg on the host's `PATH`.
- **Cloud**. Configure a key or [secret](./secrets.md) on the environment. It forwards audio to OpenAI, Grok, OpenRouter or ElevenLabs.

**Clean up transcripts** sends the transcript and surrounding draft to a [text generation model](./text-generation.md), even after local dictation. Leave it off to avoid that extra request.

## Send a recording

Enable **Raw audio** for compatible models. Recordings can upload as soon as attached, skip transcription and remain in sent messages. Other models still dictate. Codex needs a CLI connection for audio. [Antigravity](./providers-antigravity.md#skills-and-attachments) allows 20 MiB per audio file. Audio-capable ACP agents receive up to 10 MiB of WAV per message.

## Voice mode

Voice mode lets you talk with a Bot or a thread's agent. The message box turns into a voice bar, and the chat stays visible.

- **Web and desktop**: Press the voice mode button beside the microphone, or choose **Start voice mode** in the command palette. You can bind a shortcut to it in [Keybindings](./keybindings.md).
- **Phone**: Tap the waveform button, which takes Send's place while the message box is empty. If the voice or the transcription isn't set up yet, the app says what is missing and opens the setting.

Choose how you talk. The bar remembers your choice:

- **Hold**: Hold **Hold to talk**, speak, and let go to send. On web and desktop, the dictation shortcut (`mod+shift+d`) does the same from anywhere in the chat, and `Space` does while the button has focus. You can also hold it while the agent works, to add something, or while it speaks, to interrupt.
- **Open mic**: Just speak. When you stop for about a second, your message is sent. **Mute** closes the microphone until you want it again.

Your transcription settings, dictionary, cleanup, and **Raw audio** apply as usual. The agent knows you are listening, so it answers briefly, and says what it is about to check before it starts working. What it writes is read aloud as it arrives with your [read aloud](./composer.md#read-replies-aloud) voice. On web and desktop, your system voice is used if read aloud is off.

- **Interrupt** stops the voice, and so does `Esc` while it speaks. The agent's work goes on, and you hear what it writes next.
- **End** closes the bar. The agent's work goes on.
- **Questions**: The question and its options are read aloud, and an open mic closes. Hold **Hold to talk** to answer in your own words, or choose an option on the screen.
- **Permission requests**: Voice mode says one is waiting. Answer it on the screen; voice never approves one.
- **Failed or stopped turns**: Press **Resume**, or hold **Hold to talk**, to talk again.

Voice mode also turns off when you open another thread, close the tab, press `Esc` while you talk, or say nothing for 2 minutes. On the phone, the screen stays on, and voice mode turns off when you leave the chat. A sentence you were still saying is not sent. Text already in the message box is sent with your next spoken words, and the bar shows it. The microphone stays closed while a reply is read in **Open mic**, so speaking over it doesn't interrupt it.

### With the phone locked

In the D3 Code app for Android, voice mode goes on when you lock the phone or switch to another app. In **Open mic** you can keep talking. In **Hold** you hear the reply, and talk again once you are back in the app.

- A notification says who you are talking with and what voice mode is doing. Tap it to return to the chat, or press **End** in it.
- A phone call pauses voice mode, which goes on when the call ends. The sentence the call interrupted is not sent, and a reply it cut off is read again from the start.
- When the connection drops, voice mode waits up to 2 minutes for it. If it doesn't come back, voice mode turns off and a notification says so.
- Closing the app from the recent apps list ends voice mode.

On the iPhone, voice mode turns off when you leave the app.

## Troubleshooting

Under **Settings → Voice → Advanced**, use **Test microphone** for local playback, check microphone priority and choose **Models → Use model** after downloading. Add unusual terms to your dictionary. To hide the microphone turn off both transcription and raw audio, or disable **Enable dictation** on mobile.
