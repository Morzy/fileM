; Preserve local data during both upgrades and uninstall, including WAL files.
!macro customRemoveFiles
  Push $R0
  Push $R1
  SetOutPath "$TEMP"
  FindFirst $R0 $R1 "$INSTDIR\*.*"
  filem_remove_next:
    StrCmp $R1 "" filem_remove_done
    StrCmp $R1 "." filem_remove_continue
    StrCmp $R1 ".." filem_remove_continue
    StrCmp $R1 "data" filem_remove_continue
    StrCmp $R1 "config.json" filem_remove_continue
    ClearErrors
    IfFileExists "$INSTDIR\$R1\*.*" filem_remove_directory filem_remove_file
    filem_remove_directory:
      RMDir /r "$INSTDIR\$R1"
      Goto filem_remove_check
    filem_remove_file:
      Delete "$INSTDIR\$R1"
    filem_remove_check:
      IfErrors filem_remove_failed
    filem_remove_continue:
      FindNext $R0 $R1
      Goto filem_remove_next
    filem_remove_failed:
      FindClose $R0
      Pop $R1
      Pop $R0
      Abort "Unable to remove application files. Close FileM and try again."
  filem_remove_done:
    FindClose $R0
    ; Remove the directory only if it is empty.
    RMDir "$INSTDIR"
    Pop $R1
    Pop $R0
!macroend
