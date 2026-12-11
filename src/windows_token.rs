#[cfg(windows)]
pub(crate) fn describe_current() -> String {
    windows::describe_current()
}

#[cfg(not(windows))]
pub(crate) fn describe_current() -> String {
    "TokenIntegrityLevel=недоступно; TokenIsAppContainer=недоступно (только Windows)".into()
}

#[cfg(windows)]
mod windows {
    use std::ffi::c_void;
    use std::io;
    use std::mem::{size_of, MaybeUninit};
    use std::ptr;
    use std::slice;

    type Handle = *mut c_void;
    const TOKEN_QUERY: u32 = 0x0008;
    const TOKEN_INTEGRITY_LEVEL: i32 = 25;
    const TOKEN_IS_APP_CONTAINER: i32 = 29;

    #[repr(C)]
    struct TokenMandatoryLabel {
        sid: *mut c_void,
        attributes: u32,
    }

    #[repr(C)]
    struct IntegrityBuffer {
        label: TokenMandatoryLabel,
        // Заголовок SID (8 байт) и до 15 подидентификаторов DWORD.
        sid_storage: [u32; 2 + 15],
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetCurrentProcess() -> Handle;
        fn CloseHandle(handle: Handle) -> i32;
    }

    #[link(name = "advapi32")]
    unsafe extern "system" {
        fn OpenProcessToken(process: Handle, access: u32, token: *mut Handle) -> i32;
        fn GetTokenInformation(
            token: Handle,
            class: i32,
            buffer: *mut c_void,
            capacity: u32,
            written: *mut u32,
        ) -> i32;
    }

    struct Token(Handle);

    impl Drop for Token {
        fn drop(&mut self) {
            // Закрываем только дескриптор токена, не псевдодескриптор процесса.
            unsafe { CloseHandle(self.0) };
        }
    }

    pub(super) fn describe_current() -> String {
        let mut handle = ptr::null_mut();
        if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut handle) } == 0 {
            let error = io::Error::last_os_error();
            return format!(
                "TokenIntegrityLevel=недоступно; TokenIsAppContainer=недоступно; OpenProcessToken: {error}"
            );
        }
        let token = Token(handle);
        format!(
            "TokenIntegrityLevel={}; TokenIsAppContainer={}",
            display(integrity_rid(&token).map(|rid| format!("S-1-16-{rid}"))),
            display(is_app_container(&token)),
        )
    }

    fn display(value: io::Result<impl ToString>) -> String {
        match value {
            Ok(value) => value.to_string(),
            Err(error) => format!("недоступно ({error})"),
        }
    }

    fn integrity_rid(token: &Token) -> io::Result<u32> {
        const SID_LEN: usize = 12;
        const LABEL_LEN: usize = size_of::<TokenMandatoryLabel>();
        const CAPACITY: usize = size_of::<IntegrityBuffer>();
        let mut buffer = MaybeUninit::<IntegrityBuffer>::zeroed();
        let base = buffer.as_mut_ptr().cast::<u8>();
        let mut written = 0;
        if unsafe {
            GetTokenInformation(
                token.0,
                TOKEN_INTEGRITY_LEVEL,
                base.cast(),
                CAPACITY as u32,
                &mut written,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        let written = written as usize;
        let invalid = || io::Error::new(io::ErrorKind::InvalidData, "некорректный SID целостности");
        if !(LABEL_LEN + SID_LEN..=CAPACITY).contains(&written) {
            return Err(invalid());
        }

        // Заголовок выровнен; указатель SID читаем только после проверки длины.
        let sid = unsafe { (*base.cast::<TokenMandatoryLabel>()).sid };
        let offset = (sid as usize)
            .checked_sub(base as usize)
            .filter(|offset| (LABEL_LEN..=written - SID_LEN).contains(offset))
            .ok_or_else(invalid)?;
        // Читаем SID из самого буфера, не разыменовывая возвращённый указатель.
        let sid = unsafe { slice::from_raw_parts(base.add(offset), SID_LEN) };
        if sid[..8] != [1, 1, 0, 0, 0, 0, 0, 16] {
            return Err(invalid());
        }
        Ok(u32::from_le_bytes([sid[8], sid[9], sid[10], sid[11]]))
    }

    fn is_app_container(token: &Token) -> io::Result<bool> {
        const DWORD_LEN: u32 = size_of::<u32>() as u32;
        let mut value = 0u32;
        let mut written = 0;
        if unsafe {
            GetTokenInformation(
                token.0,
                TOKEN_IS_APP_CONTAINER,
                ptr::from_mut(&mut value).cast(),
                DWORD_LEN,
                &mut written,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        if written != DWORD_LEN {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "некорректный размер значения TokenIsAppContainer",
            ));
        }
        Ok(value != 0)
    }
}
