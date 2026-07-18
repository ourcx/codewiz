export type SidebarMessage = {
	type: 'selectedCode' | 'currentFile';
	title: string;
	fileName: string;
	language: string;
	content: string;
};