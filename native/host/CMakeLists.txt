add_executable(SoundDeckHost main.cpp input-details.cpp stream.cpp)
target_link_libraries(SoundDeckHost PRIVATE direct_options sounddeck_transport sounddeck_aec
  advapi32 cfgmgr32 ole32 shell32 uuid winmm avrt)

add_executable(SoundDeckAudioSetup setup.cpp)
target_link_libraries(SoundDeckAudioSetup PRIVATE direct_options advapi32 ole32 user32 uuid)
if(MINGW)
  target_link_options(SoundDeckHost PRIVATE -municode)
  target_link_options(SoundDeckAudioSetup PRIVATE -municode)
endif()
install(TARGETS SoundDeckHost SoundDeckAudioSetup RUNTIME DESTINATION .)

if(BUILD_TESTING)
  add_executable(CablePinsTests cable-pins-test.cpp)
  target_link_libraries(CablePinsTests PRIVATE direct_options)
  add_test(NAME CablePinsTests COMMAND CablePinsTests)

  add_executable(DirectAudioBridgeTests audio-bridge-test.cpp)
  target_link_libraries(DirectAudioBridgeTests PRIVATE direct_options)
  add_test(NAME DirectAudioBridgeTests COMMAND DirectAudioBridgeTests)
endif()
